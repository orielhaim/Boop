package app.boop.marmot

import android.graphics.Bitmap
import androidx.test.platform.app.InstrumentationRegistry
import dev.ipf.marmotkit.*
import app.boop.social.ffi.DraftContent
import app.boop.social.ffi.FeedSource
import app.boop.social.ffi.IdentityBase
import app.boop.social.ffi.IdentityChange
import app.boop.social.ffi.IdentityKind
import app.boop.social.ffi.IdentityMutationOutcome
import app.boop.social.ffi.ListEntry
import app.boop.social.ffi.ListPrivacy
import app.boop.social.ffi.PostAttachment
import app.boop.social.ffi.PostComposition
import app.boop.social.ffi.SocialCancellation
import app.boop.social.ffi.PublicationState
import app.boop.social.ffi.RelayConfig
import app.boop.social.ffi.WindowActivity
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URI
import java.net.InetSocketAddress
import java.net.Socket
import java.net.HttpURLConnection
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class MarmotRelayTest {
  @Test fun mdkReferencesRespectContextAndSeparateUntrustedHints() {
    BoopMarmotModule.initializeBindings(InstrumentationRegistry.getInstrumentation().targetContext)
    val key = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
    val profile = "nprofile1qqs8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqpzfmhxue69uhhgetnwshx27rpd4cxceglhlf5u"
    val note = "note10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqsutyr9"
    val target = checkNotNull(referenceDocument("nostr:$profile", ReferenceContextFfi.IDENTITY))
    assertEquals(key, target["key"])
    assertEquals("wss://test.example", (target["relays"] as List<*>).single().toString().trimEnd('/'))
    assertEquals(key, referenceDocument("nostr:$note", ReferenceContextFfi.PROSE)?.get("id"))
    assertNull(referenceDocument(note, ReferenceContextFfi.IDENTITY))
    assertNull(referenceDocument(key, ReferenceContextFfi.PROSE))
    assertNull(referenceDocument("nostr:$key", ReferenceContextFfi.IDENTITY))
  }

  @Test fun socialBindingsSignAndVerifyThroughTheMdkHostWithoutSharingRuntime() = runBlocking {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "social-host-${UUID.randomUUID()}").apply { mkdirs() }
    val relay = InstrumentationRegistry.getArguments().getString("relay")?.let(::controlledLoopbackRelay)
    val setupRelays = listOf(relay ?: "ws://127.0.0.1:1")
    val kit = Marmot.newWithConfiguration(
      File(root, "mdk").canonicalPath,
      setupRelays,
      MarmotOptions(
        relayPolicy = RelayPolicyFfi.ALLOW_LOOPBACK,
        deployment = marmotDeploymentNeutral().copy(keychainService = "app.boop.test.${root.name}"),
      ),
    )
    val profile = UserProfileMetadataFfi("Social host fixture", "Social host fixture", null, null, null, null, null)
    var social: SocialNativeOwner? = null
    var account: String? = null
    var storageKey: ByteArray? = null
    try {
      kit.start()
      val createdAccount = kit.createIdentityWithInitialProfile(profile, setupRelays, setupRelays, setupRelays, true).account.accountIdHex
      account = createdAccount
      val key = SocialStorageKey.load(context, createdAccount)
      storageKey = key
      val roundTrip = SocialStorageKey.load(context, createdAccount)
      assertArrayEquals(key, roundTrip)
      roundTrip.fill(0)
      fun moderation(snapshot: BlockListSnapshotFfi) = app.boop.social.ffi.HostModerationSnapshot(
        snapshot.revision,
        snapshot.users.map { it.publicKey },
        app.boop.social.ffi.HostMuteList(
          snapshot.muteListEventId, snapshot.muteListCreatedAt, snapshot.publicMutes,
          snapshot.privateMutes,
        ),
      )
      class MutationBarrier {
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val finished = CompletableDeferred<Boolean>()
      }
      val mutationBarrier = java.util.concurrent.atomic.AtomicReference<MutationBarrier?>()
      val owner = SocialNativeOwner(
        storageRoot = File(root, "social").canonicalPath,
        allowLoopbackRelay = relay != null,
        accountEligible = { requested ->
          kit.listAccounts().any { it.accountIdHex == requested && it.localSigning && !it.signedOut && !it.unlinked }
        },
        signWithMdk = { requested, event -> kit.signNostrEvent(requested, event) },
        cipherWithMdk = { request ->
          kit.nostrCipher(request.account, request.peer, request.payload, request.nip44, request.encrypt)
        },
        readBlockList = { requested ->
          kit.subscribeBlockedUsers(requested).use { stream -> moderation(checkNotNull(stream.snapshot())) }
        },
        waitForBlockListChange = { requested, revision ->
          kit.subscribeBlockedUsers(requested).use { stream ->
            var snapshot = checkNotNull(stream.snapshot())
            while (snapshot.revision == revision) snapshot = checkNotNull(stream.next())
            moderation(snapshot)
          }
        },
        readAuthoritativeIdentity = { requested, kind -> kit.readSocialIdentity(requested, kind) },
        readAuthoritativeMutes = { requested, check ->
          check()
          checkNotNull(moderation(kit.refreshSocialMuteList(requested)).muteList)
        },
        writeIdentity = { request, dispatchAllowed ->
          val barrier = mutationBarrier.get()
          var reachedMdk = false
          try {
            barrier?.let {
              withContext(NonCancellable) {
                it.entered.complete(Unit)
                it.release.await()
              }
            }
            kit.applySocialIdentity(request) {
              dispatchAllowed()
              reachedMdk = true
            }
          } finally {
            barrier?.finished?.complete(reachedMdk)
          }
        },
        postNotification = { _, _ -> },
      )
      social = owner
      val session = owner.activate(createdAccount, key, foreground = true)
      val authorizationProbe = DraftContent.Post(PostComposition(
        text = "Authorization probe", hashtags = emptyList(), mentionedAuthors = emptyList(),
        sensitive = false, attachments = emptyList(),
      ))
      assertTrue(runCatching { session.createDraft(authorizationProbe) }.isFailure)
      owner.setAuthorization(session, enabled = true, unlocked = false)
      assertTrue(runCatching { session.createDraft(authorizationProbe) }.isFailure)
      owner.setAuthorization(session, enabled = true, unlocked = true)

      owner.setForeground(false, generation = 1)
      owner.setForeground(true, generation = 0)
      assertTrue(runCatching { session.createDraft(authorizationProbe) }.isFailure)
      owner.setForeground(true, generation = 2)
      SocialCancellation().use { cancellation ->
        session.beginPublicMediaUpload(cancellation).use { source ->
          assertEquals(4uL, session.appendPublicMedia(source, 0uL, "blob".encodeToByteArray(), cancellation))
          assertEquals(4uL, source.stagedBytes())
          source.release()
          assertTrue(runCatching { source.stagedBytes() }.isFailure)
        }
      }

      if (relay != null) {
        session.configureRelays(listOf(RelayConfig(url = relay, read = true, write = true, discovery = false)))
        val draft = session.createDraft(DraftContent.Post(PostComposition(
          text = "Published through the controlled local relay",
          hashtags = emptyList(),
          mentionedAuthors = emptyList(),
          sensitive = false,
          attachments = listOf(PostAttachment(
            url = "https://cdn.example.org/fixture.png",
            mimeType = "image/png",
            sha256 = "a".repeat(64),
            size = 4uL,
            width = null,
            height = null,
            alt = null,
            spoiler = true,
          )),
        )))
        val request = JSONObject().put("kind", "publish_draft")
          .put("id", draft.id).put("revision", draft.revision.toString())
        val token = "draft:${draft.id}:${draft.revision}"
        SocialCancellation().use {
          val receipt = JSONObject(session.actionJson(request.toString(), it))
          assertEquals(token, receipt.getString("token"))
        }
        var publishedId: String? = null
        withTimeout(10_000) {
          while (publishedId == null) {
            val status = checkNotNull(session.publicationStatus(token))
            if (!status.localCachePending && (status.state == PublicationState.ACKNOWLEDGED || status.state == PublicationState.REPLICATED)) {
              publishedId = checkNotNull(status.eventId)
            } else {
              delay(20)
            }
          }
        }
        val cached = JSONObject(checkNotNull(session.cachedEventJson(checkNotNull(publishedId))))
        assertEquals(publishedId, cached.getString("id"))
        assertEquals(createdAccount, cached.getString("pubkey"))
        assertEquals(1, cached.getInt("kind"))
        assertEquals(128, cached.getString("sig").length)
        assertTrue(cached.getString("content").endsWith("https://cdn.example.org/fixture.png"))
        assertTrue(cached.getJSONArray("tags").toString().contains("spoiler 1"))
        assertTrue(session.recentCachedNotesJson(10u).any { JSONObject(it).getString("id") == publishedId })
        SocialCancellation().use {
          val receipt = JSONObject(session.actionJson(request.toString(), it))
          assertEquals(publishedId, receipt.getString("event_id"))
        }
        session.discardDraft(draft.id, draft.revision)
        assertNull(session.readDraft(draft.id))

        SocialCancellation().use { cancellation ->
          session.openFeed(FeedSource.Profile(createdAccount), 10u, cancellation).use { window ->
            window.setActivity(WindowActivity.FOCUSED, listOf(checkNotNull(publishedId)))
            session.publishPost(UUID.randomUUID().toString(), authorizationProbe, cancellation)
            val pending = withTimeout(10_000) {
              var snapshot = window.snapshot()
              while (snapshot.info.pending.count == 0u) {
                window.observe(snapshot.revision, cancellation)
                snapshot = window.snapshot()
              }
              snapshot
            }
            assertEquals(listOf(publishedId), pending.posts.map { it.id })
            val revealed = window.jumpToStart(pending.revision)
            assertNotEquals(publishedId, checkNotNull(revealed.target))
            assertEquals(0u, window.snapshot().info.pending.count)
            window.closeWindow()
          }
        }

        SocialCancellation().use { cancellation ->
          suspend fun baseFor(kind: IdentityKind) = session.currentIdentity(kind, cancellation)
            ?.let { IdentityBase.Current(it.eventId) } ?: IdentityBase.Initialize
          val about = IdentityChange.SetProfileField(app.boop.social.ffi.ProfileField.ABOUT, "Verified host profile")
          val previous = baseFor(IdentityKind.PROFILE)
          val token = UUID.randomUUID().toString()
          assertEquals(IdentityMutationOutcome.Applied, session.mutateIdentity(token, previous, about, cancellation))
          val applied = baseFor(IdentityKind.PROFILE)
          assertNotEquals(previous, applied)
          assertEquals("Verified host profile", kit.cachedIdentityProjections(listOf(createdAccount)).single().profile?.about)
          assertEquals(IdentityMutationOutcome.Applied, session.mutateIdentity(token, previous, about, cancellation))
          assertEquals(applied, baseFor(IdentityKind.PROFILE))
          val followed = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
          for (present in listOf(true, false)) {
            val start = baseFor(IdentityKind.FOLLOWS)
            val edit = IdentityChange.SetFollow(followed, present)
            assertEquals(IdentityMutationOutcome.Applied, session.mutateIdentity(
              UUID.randomUUID().toString(), start, edit, cancellation,
            ))
            val head = JSONObject(checkNotNull(kit.socialIdentityHead(createdAccount, 3uL)))
            val tags = head.getJSONArray("tags")
            assertEquals(present, (0 until tags.length()).any { tags.getJSONArray(it).optString(1) == followed })
          }
          val initial = session.currentIdentity(IdentityKind.MUTES, cancellation)
          val base = initial?.let { IdentityBase.Current(it.eventId) } ?: IdentityBase.Initialize
          val entry = ListEntry.Word("atomic native snapshot fixture")
          val add = IdentityChange.SetMuteListEntry(entry, ListPrivacy.PRIVATE, true)
          val mutation = UUID.randomUUID().toString()
          assertEquals(IdentityMutationOutcome.Applied, session.mutateIdentity(mutation, base, add, cancellation))
          val head = checkNotNull(session.currentIdentity(IdentityKind.MUTES, cancellation))
          kit.subscribeBlockedUsers(createdAccount).use { stream ->
            val snapshot = checkNotNull(stream.snapshot())
            assertEquals(head.eventId, snapshot.muteListEventId)
            assertEquals(head.createdAt, snapshot.muteListCreatedAt)
            assertTrue(snapshot.users.isEmpty())
            assertTrue(snapshot.privateMutes.contains(listOf("word", entry.word)))
          }
          session.resetCache()
          assertEquals(IdentityMutationOutcome.Applied, session.mutateIdentity(
            UUID.randomUUID().toString(), IdentityBase.Current(head.eventId),
            IdentityChange.SetMuteListEntry(entry, ListPrivacy.PRIVATE, false), cancellation,
          ))
          assertEquals(IdentityMutationOutcome.Applied, session.mutateIdentity(mutation, base, add, cancellation))
        }

        val barrier = MutationBarrier()
        mutationBarrier.set(barrier)
        val head = SocialCancellation().use { checkNotNull(session.currentIdentity(IdentityKind.MUTES, it)) }
        val revokedWord = ListEntry.Word("revoked mutation fixture")
        val mutation = async {
          runCatching {
            SocialCancellation().use {
              session.mutateIdentity(
                UUID.randomUUID().toString(), IdentityBase.Current(head.eventId),
                IdentityChange.SetMuteListEntry(revokedWord, ListPrivacy.PRIVATE, true), it,
              )
            }
          }
        }
        try {
          withTimeout(10_000) { barrier.entered.await() }
          owner.setAuthorization(session, enabled = true, unlocked = false)
          owner.setAuthorization(session, enabled = true, unlocked = true)
        } finally {
          barrier.release.complete(Unit)
        }
        assertTrue(withTimeout(10_000) { mutation.await() }.isFailure)
        assertFalse(withTimeout(10_000) { barrier.finished.await() })
        mutationBarrier.set(null)
        assertFalse(kit.refreshSocialMuteList(createdAccount).privateMutes.contains(listOf("word", revokedWord.word)))
      }

      owner.retire(createdAccount)
      assertTrue(runCatching { session.createDraft(authorizationProbe) }.isFailure)
      val later = JSONObject().put("pubkey", createdAccount).put("created_at", 1).put("kind", 1)
        .put("tags", org.json.JSONArray()).put("content", "MDK remains independently usable")
      assertEquals(128, kit.signNostrEvent(createdAccount, later.toString()).length)

      val replacement = owner.activate(createdAccount, key, foreground = true)
      owner.setAuthorization(session, enabled = true, unlocked = true)
      assertTrue(runCatching { replacement.createDraft(authorizationProbe) }.isFailure)
      owner.retire(createdAccount)
      kit.removeAccount(createdAccount)
      assertFalse(kit.listAccounts().any { it.accountIdHex == createdAccount })
      owner.removeAccount(createdAccount)
      owner.removeAccount(createdAccount)
      assertFalse(File(root, "social/$createdAccount").exists())
    } finally {
      try { social?.shutdown() } finally {
        storageKey?.fill(0)
        account?.let { runCatching { SocialStorageKey.remove(context, it) } }
        try { kit.shutdownAndClose() } finally { root.deleteRecursively() }
      }
    }
  }

  private fun controlledLoopbackRelay(value: String): String {
    val uri = URI(value)
    val host = checkNotNull(uri.host) { "Invalid controlled relay URL" }
    val octets = host.split('.')
    val ipv4Loopback = octets.size == 4 && octets.first() == "127" &&
      octets.all { octet -> octet.toIntOrNull()?.let { it in 0..255 && it.toString() == octet } == true }
    assertTrue("relay runner argument must use a literal loopback address", ipv4Loopback || host == "[::1]" || host == "::1")
    assertTrue("relay runner argument must use ws on an explicit port", uri.scheme == "ws" && uri.port in 1..65535)
    assertNull(uri.userInfo)
    assertNull(uri.fragment)
    return value
  }

  @Test fun attachmentHandoffProviderOpensOnlyRegisteredReadOnlyLeases() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val directory = File(context.noBackupFilesDir, "handoff-test-${UUID.randomUUID()}").apply { mkdir() }
    val file = File(directory, "report 100%.pdf").apply { writeText("%PDF-1.7") }
    val lease = UUID.randomUUID().toString()
    val generation = UUID.randomUUID().toString()
    try {
      AttachmentHandoffProvider.activate("owner", generation)
      assertTrue(AttachmentHandoffProvider.register("owner", generation, lease, file.path, file.name))
      assertNull(AttachmentHandoffProvider.uri(context, "other", generation, lease))
      val (uri, _) = checkNotNull(AttachmentHandoffProvider.uri(context, "owner", generation, lease))
      val resolver = context.contentResolver
      assertEquals("application/pdf", resolver.getType(uri))
      assertEquals("%PDF-1.7", resolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() })
      resolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        assertTrue(it.moveToFirst())
        assertEquals(file.name, it.getString(0))
      } ?: fail("Handoff file has no display name")
      assertTrue(runCatching { resolver.openFileDescriptor(uri, "w")?.close() }.isFailure)
      val other = UUID.randomUUID().toString()
      val sheet = File(directory, "דוח 3.1.27.xlsx").apply { writeText("spreadsheet payload") }
      assertTrue(AttachmentHandoffProvider.register("owner", generation, other, sheet.path, sheet.name))
      val (sheetUri, type) = checkNotNull(AttachmentHandoffProvider.uri(context, "owner", generation, other))
      assertEquals("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", type)
      assertEquals(type, resolver.getType(sheetUri))
      assertEquals("spreadsheet payload", resolver.openInputStream(sheetUri)?.bufferedReader()?.use { it.readText() })
      AttachmentHandoffProvider.release(lease)
      assertTrue(runCatching { resolver.openInputStream(uri)?.close() }.isFailure)
      assertEquals("spreadsheet payload", resolver.openInputStream(sheetUri)?.bufferedReader()?.use { it.readText() })
      AttachmentHandoffProvider.release(other)
      assertTrue(AttachmentHandoffProvider.register("owner", generation, lease, file.path, file.name))
      AttachmentHandoffProvider.retire("owner", generation)
      assertNull(AttachmentHandoffProvider.uri(context, "owner", generation, lease))
      assertTrue(runCatching { resolver.openInputStream(uri)?.close() }.isFailure)
    } finally {
      AttachmentHandoffProvider.retire("owner", generation)
      AttachmentHandoffProvider.release(lease)
      directory.deleteRecursively()
    }
  }

  @Test fun sharedMediaUsesIndependentNativeHistoryCollections() = runBlocking {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val arguments = InstrumentationRegistry.getArguments()
    val relay = checkNotNull(arguments.getString("relay"))
    val blossom = checkNotNull(arguments.getString("blossom"))
    val context = instrumentation.targetContext
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "fixture-${UUID.randomUUID()}")
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    try {
      alice.start()
      bob.start()
      for (client in listOf(alice, bob)) {
        await("${client.directory.name} ready for messaging") {
          client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
        }
      }
      assertNull(alice.kit.existingDirectConversation(alice.key, bob.key))
      assertTrue(alice.kit.chatList(alice.key, true).isEmpty())
      val direct = alice.kit.startDirectConversation(alice.key, bob.key)
      assertEquals(direct, alice.kit.existingDirectConversation(alice.key, bob.key)?.groupIdHex)
      bob.accept(direct)
      val reply = alice.kit.sendTextWithClientToken(alice.key, direct, "Shared media reply fixture", "shared-media-reply")
      bob.receives(direct, alice.key, "Shared media reply fixture")
      mediaRoundTrip(alice, bob, direct, blossom, reply.messageIdHex)
      val photos = listOf("covered", "visible").map { label ->
        val file = File(alice.directory, "$label.png").apply { writeText("Fixture $label") }
        MediaFileUploadAttachmentRequestFfi(file.canonicalPath, file.length().toULong(), file.name, "image/png", "2x2", null)
      }
      val metadata = photos.mapIndexed { index, input ->
        val display = mediaPresentation(if (index == 0) "spoiler" else "file", input.mediaType)
        mediaMetadata(index, checkNotNull(input.expectedSize), null, emptyList(), display)
      }
      assertEquals("file", mediaPresentation("spoiler", "video/mp4"))
      val album = MediaFileUploadRequestFfi(photos, "Spoiler album", true, blossom, metadata)
      MediaFileTransferControlFfi().use { control ->
        assertNotNull(alice.kit.uploadMediaFilesWithClientToken(alice.key, direct, album, control, "mixed-spoiler").acceptance)
      }
      bob.receives(direct, alice.key, "Spoiler album")
      bob.close()
      bob.start()
      val row = bob.kit.timelineMessages(bob.key, latestTimeline(direct, "Spoiler album")).messages.single()
      val flags = row.media.map { (attachmentDocument(row, it)["metadata"] as List<*>).last() }
      assertEquals(listOf("spoiler", "file"), flags)
      val large = File(alice.directory, "large-outgoing.bin")
      val stagedLarge = File(alice.directory, "large-outgoing.stage")
      val bytes = 48L * 1024 * 1024 + 17
      java.io.RandomAccessFile(large, "rw").use { it.setLength(bytes) }
      val stageKey = "92".repeat(32)
      assertEquals(bytes.toULong(), alice.stageOutgoingFile(large.canonicalPath, stagedLarge.canonicalPath, stageKey))
      assertTrue(large.delete())
      alice.close()
      alice.start()
      assertEquals(bytes.toULong(), alice.stageOutgoingFile(large.canonicalPath, stagedLarge.canonicalPath, stageKey))
      assertTrue(stagedLarge.delete())
    } finally {
      alice.close()
      bob.close()
      root.deleteRecursively()
    }
  }

  @Test fun generatedIdentityKeepsItsProfileAndNativeSignerAcrossRestart() = runBlocking {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    BoopMarmotModule.initializeBindings(context)
    val directory = File(context.noBackupFilesDir, "fixture-${UUID.randomUUID()}")
    val relays = listOf("ws://127.0.0.1:1")
    var key: String? = null
    try {
      repeat(2) { attempt ->
        val kit = Marmot.newWithConfiguration(directory.canonicalPath, relays, MarmotOptions(
          relayPolicy = RelayPolicyFfi.ALLOW_LOOPBACK,
          deployment = marmotDeploymentNeutral().copy(
            keychainService = "app.boop.test.${directory.name}",
            discoveryIndexerRelays = listOf("ws://127.0.0.1:2"),
          ),
        ))
        try {
          // The preview must work before start and honor an existing
          // account's persisted restriction even when the host passes false.
          val preview = kit.accountSetupDestinations(key, relays, relays, false)
          val declared = preview.single { it.declared }
          assertTrue(declared.selected)
          assertEquals(1, URI(declared.endpoint).port)
          assertEquals(attempt == 0, preview.any { it.publicIndexer && URI(it.endpoint).port == 2 })
          assertEquals(listOf(declared), kit.accountSetupDestinations(key, relays, relays, true))
          kit.start()
          if (attempt == 0) {
            val profile = UserProfileMetadataFfi("Offline fixture", "Offline fixture", null, null, null, null, null)
            val result = withTimeout(10_000) { kit.createIdentityWithInitialProfile(profile, relays, relays, relays, true) }
            key = result.account.accountIdHex
            assertEquals("Offline fixture", result.profile.name)
          }
          val account = checkNotNull(key)
          assertTrue(kit.accountSelectedRelaysOnly(account))
          assertEquals(account, kit.listAccounts().single().accountIdHex)
          assertEquals("Offline fixture", kit.userProfile(account)?.name)
          val event = JSONObject().put("pubkey", account).put("created_at", 1).put("kind", 1)
            .put("tags", org.json.JSONArray()).put("content", "native signer")
          assertEquals(128, kit.signNostrEvent(account, event.toString()).length)
          val encrypted = kit.nostrCipher(account, account, "account payload", true, true)
          assertEquals("account payload", kit.nostrCipher(account, account, encrypted, true, false))
          val other = kit.prepareIdentityImport("1".padStart(64, '0'), "")
          other.use {
            event.put("pubkey", it.publicKey())
            assertTrue(runCatching { kit.signNostrEvent(account, event.toString()) }.isFailure)
          }
          if (attempt == 1) {
            kit.removeAccount(account)
            assertTrue(kit.listAccounts().isEmpty())
            assertTrue(runCatching { kit.revealNsec(account) }.isFailure)
          }
        } finally {
          try { kit.shutdownAndClose() } finally { kit.close() }
        }
      }
    } finally { directory.deleteRecursively() }
  }

  @Test fun queuedTextAndPollKeepTheirIdentityAcrossRestart() = runBlocking {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val relay = checkNotNull(InstrumentationRegistry.getArguments().getString("relay"))
    BoopMarmotModule.initializeBindings(instrumentation.targetContext)
    val root = File(instrumentation.targetContext.noBackupFilesDir, "queue-fixture-${UUID.randomUUID()}")
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    try {
      alice.start()
      bob.start()
      for (client in listOf(alice, bob)) {
        await("${client.directory.name} ready for queued messages") {
          client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
        }
      }
      val group = alice.kit.startDirectConversation(alice.key, bob.key)
      bob.accept(group)
      val text = "Identical queued text"
      val firstTags = listOf(listOf("boop-send-nonce", "a".repeat(64)))
      val secondTags = listOf(listOf("boop-send-nonce", "b".repeat(64)))
      val first = alice.kit.submitTaggedText(alice.key, group, text, firstTags, "test-local-first")
      val second = alice.kit.submitTaggedText(alice.key, group, text, secondTags, "test-local-second")
      assertNotEquals(first.messageIdHex, second.messageIdHex)
      suspend fun submitPoll() = alice.kit.submitTaggedPoll(alice.key, group, "Pick one", listOf("A", "B"),
        PollTypeFfi.SINGLE_CHOICE, null, emptyList(), "test-local-poll")
      val poll = submitPoll()
      alice.close()
      alice.start()
      assertEquals(first.messageIdHex, alice.kit.submitTaggedText(alice.key, group, text, firstTags, "test-local-first").messageIdHex)
      assertEquals(poll.messageIdHex, submitPoll().messageIdHex)
      val expected = setOf(first.messageIdHex, second.messageIdHex, poll.messageIdHex)
      await("three distinct durable submissions arrive") {
        val received = bob.kit.timelineMessages(bob.key, TimelineMessageQueryFfi(group, null, null, null, null,
          cursorGroupId = null, before = null, beforeMessageId = null, after = null, afterMessageId = null, limit = 40u)).messages
        received.filter { it.messageIdHex in expected }.map { it.messageIdHex }.toSet() == expected
      }
      verifyPollVoting(alice, bob, group, poll.messageIdHex, "Pick one")
    } finally {
      alice.close()
      bob.close()
      root.deleteRecursively()
    }
  }

  @Test fun contactShareSurvivesPreparedHistoryReplySearchAndDeletion() = runBlocking {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val relay = checkNotNull(InstrumentationRegistry.getArguments().getString("relay"))
    BoopMarmotModule.initializeBindings(instrumentation.targetContext)
    val root = File(instrumentation.targetContext.noBackupFilesDir, "contact-fixture-${UUID.randomUUID()}")
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    val body = "👤 nostr:npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d"
    val tag = listOf("boop-contact", "1")
    try {
      alice.start()
      bob.start()
      for (client in listOf(alice, bob)) await("contact fixture ready") {
        client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
      }
      val group = alice.kit.startDirectConversation(alice.key, bob.key)
      bob.accept(group)
      val tags = listOf(listOf("boop-send-nonce", "e".repeat(64)), tag)
      val sent = alice.kit.submitTaggedText(alice.key, group, body, tags, "share-contact")
      bob.receives(group, alice.key, body)
      await("inbox projection has the shared identity") {
        bob.kit.chatListRow(bob.key, group)?.lastMessage?.plaintext == body
      }
      val hit = bob.kit.timelineMessages(bob.key, latestTimeline(group, "👤 nostr:")).messages.single()
      assertEquals(sent.messageIdHex, hit.messageIdHex)
      assertEquals(body, hit.plaintext)
      assertTrue(hit.tags.any { it.values == tag })
      val reply = bob.kit.submitTaggedReply(bob.key, group, sent.messageIdHex, body,
        listOf(listOf("boop-send-nonce", "f".repeat(64)), tag), "reply-contact")
      alice.receives(group, bob.key, body)
      alice.close()
      alice.start()
      assertEquals(sent.messageIdHex,
        alice.kit.submitTaggedText(alice.key, group, body, tags, "share-contact").messageIdHex)
      val window = ConversationWindow(alice.kit.openConversationWindow(
        alice.key, group, ConversationOpenModeFfi.LATEST, null, 20u, 15_000u))
      try {
        val rows = (checkNotNull(window.initial())["messages"] as List<*>).filterIsInstance<Map<*, *>>()
        val original = rows.single { it["id"] == sent.messageIdHex }
        val response = rows.single { it["id"] == reply.messageIdHex }
        for (row in listOf(original, response)) {
          assertEquals(9, row["eventKind"])
          assertEquals(body, row["text"])
          assertTrue((row["attachments"] as List<*>).isEmpty())
        }
        assertEquals(body, (response["replyPreview"] as Map<*, *>)["text"])
      } finally {
        window.stop()
      }
      val reactionWindow = ConversationWindow(bob.kit.openConversationWindow(
        bob.key, group, ConversationOpenModeFfi.LATEST, null, 20u, 15_000u))
      try {
        checkNotNull(reactionWindow.initial())
        suspend fun waitForReaction(added: Boolean) {
          withTimeout(20_000) {
            do {
              val update = checkNotNull(reactionWindow.next())
              val item = (update["messages"] as List<*>).filterIsInstance<Map<*, *>>().single { it["id"] == sent.messageIdHex }
              val reactions = (item["reactions"] as List<*>).filterIsInstance<Map<*, *>>()
              val own = reactions.any { it["own"] == true && it["emoji"] == "👍" }
            } while (own != added)
          }
        }
        bob.kit.reactToMessage(bob.key, group, sent.messageIdHex, "👍")
        waitForReaction(true)
        bob.kit.unreactFromMessageMatching(bob.key, group, sent.messageIdHex, "👍")
        waitForReaction(false)
      } finally {
        reactionWindow.stop()
      }
      alice.kit.deleteMessage(alice.key, group, sent.messageIdHex)
      await("deleted share and its quote are unavailable") {
        val rows = bob.kit.timelineMessages(bob.key, latestTimeline(group).copy(limit = 20u)).messages
        rows.none { it.messageIdHex == sent.messageIdHex && !it.deleted } &&
          rows.single { it.messageIdHex == reply.messageIdHex }.replyPreview?.deleted != false
      }
    } finally {
      alice.close()
      bob.close()
      root.deleteRecursively()
    }
  }

  @Test fun largeSealedVideoReachesTheRecipientOnce() = runBlocking {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val args = InstrumentationRegistry.getArguments()
    val relay = checkNotNull(args.getString("relay"))
    val blossom = checkNotNull(args.getString("blossom"))
    require(URI(blossom).host == "127.0.0.1")
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "video-fixture-${UUID.randomUUID()}")
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    try {
      alice.start()
      bob.start()
      for (client in listOf(alice, bob)) await("video fixture ready") {
        client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
      }
      val group = alice.kit.startDirectConversation(alice.key, bob.key)
      bob.accept(group)
      val clip = File(root, "clip.mp4")
      // Append a valid ISO BMFF free-space box so the checked-in clip spans
      // hundreds of encrypted chunks without storing a large binary fixture.
      java.io.DataOutputStream(clip.outputStream().buffered()).use { output ->
        InstrumentationRegistry.getInstrumentation().context.assets.open("multitrack.mp4").use { it.copyTo(output) }
        val block = ByteArray(64 * 1024) { it.toByte() }
        output.writeInt(block.size * 384 + 8)
        output.writeBytes("free")
        repeat(384) { output.write(block) }
      }
      val staged = File(root, "clip.stage")
      val key = "75".repeat(32)
      val bytes = alice.stageOutgoingFile(clip.canonicalPath, staged.canonicalPath, key)
      assertEquals(clip.length().toULong(), bytes)
      val file = MediaFileUploadAttachmentRequestFfi(staged.canonicalPath, bytes, clip.name, "video/mp4", "640x360", null)
      val request = MediaFileUploadRequestFfi(listOf(file), null, true, null,
        listOf(mediaMetadata(0, bytes, null, emptyList(), "file"), listOf("boop-send-nonce", "c".repeat(64))))
      suspend fun submit() = MediaFileTransferControlFfi.sealedUpload(mapOf(staged.canonicalPath to key), listOf(blossom), false).use { control ->
        withTimeout(90_000) {
          val result = alice.kit.uploadMediaFilesWithClientToken(alice.key, group, request, control, "large-video")
          checkNotNull(result.acceptance).messageIdHex
        }
      }
      val id = submit()
      assertEquals(id, submit())
      await("one large video arrives without a filename caption") {
        val row = bob.kit.timelineMessages(bob.key, latestTimeline(group)).messages.singleOrNull()
        row?.messageIdHex == id && row.plaintext.isEmpty() && row.media.singleOrNull() is MediaAttachmentOutcomeFfi.Accepted
      }
    } finally {
      alice.close()
      bob.close()
      root.deleteRecursively()
    }
  }

  @Test fun rawAndEncryptedImportsKeepOneOfflineCheckpoint() = runBlocking {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    BoopMarmotModule.initializeBindings(context)
    val directory = File(context.noBackupFilesDir, "fixture-${UUID.randomUUID()}")
    val relays = listOf("ws://127.0.0.1:1")
    val raw = "3501454135014541350145413501453fefb02227e449e57cf4d3a3ce05378683"
    val vector = "ncryptsec1qgg9947rlpvqu76pj5ecreduf9jxhselq2nae2kghhvd5g7dgjtcxfqtd67p9m0w57lspw8gsq6yphnm8623nsl8xn9j4jdzz84zm3frztj3z7s35vpzmqf6ksu8r89qk5z2zxfmu5gv8th8wclt0h4p"
    val configuration = MarmotOptions(
      relayPolicy = RelayPolicyFfi.ALLOW_LOOPBACK,
      deployment = marmotDeploymentNeutral().copy(keychainService = "app.boop.test.${directory.name}"),
    )
    var imported: String? = null
    try {
      repeat(2) { attempt ->
        val kit = Marmot.newWithConfiguration(directory.canonicalPath, relays, configuration)
        try {
          kit.start()
          if (attempt == 0) {
            val publicKey = kit.prepareIdentityImport(raw, "").use { it.publicKey() }
            assertTrue(runCatching { kit.prepareIdentityImport(vector, "incorrect").close() }.isFailure)
            kit.prepareIdentityImport(vector, "nostr").use { prepared ->
              assertEquals(publicKey, prepared.publicKey())
              assertTrue(kit.listAccounts().isEmpty())
              val snapshot = kit.beginPreparedOnboarding(prepared, OnboardingOptionsFfi(relays, relays, relays, true))
              assertFalse(snapshot.ready)
              imported = snapshot.accountIdHex
            }
          }
          val key = checkNotNull(imported)
          assertEquals(key, kit.listAccounts().single().accountIdHex)
          assertFalse(checkNotNull(kit.onboardingSnapshot(key)).ready)
          if (attempt == 1) {
            kit.cancelOnboarding(key)
            assertTrue(kit.listAccounts().single().signedOut)
            kit.removeAccount(key)
            assertTrue(kit.listAccounts().isEmpty())
          }
        } finally {
          try { kit.shutdownAndClose() } finally { kit.close() }
        }
      }
    } finally { directory.deleteRecursively() }
  }

  @Test fun linkedDeviceRemovalStopsReopenedDeviceAndWipesNativeAccount() = runBlocking {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val arguments = InstrumentationRegistry.getArguments()
    val relay = checkNotNull(arguments.getString("relay"))
    val context = instrumentation.targetContext
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "device-unlink-${UUID.randomUUID()}")
    val primary = Client(File(root, "primary"), relay)
    val joining = Client(File(root, "joining"), relay)
    var events: EventsSubscription? = null
    var unlinkEvent: kotlinx.coroutines.Deferred<MarmotEventFfi.DeviceUnlinked>? = null
    try {
      primary.start()
      await("primary identity ready") {
        primary.kit.accountSetupReadiness(primary.key) == AccountSetupReadinessFfi.NETWORK_READY
      }
      assertTrue(primary.kit.linkedDevices(primary.key).none { !it.isThisDevice })
      assertTrue(primary.kit.deviceLinkSnapshot(primary.key).prompts.isEmpty())
      assertTrue(primary.kit.checkSignIns(primary.key).isEmpty())

      // Exercise native secret export and import in separate account databases.
      joining.start(primary.kit.revealNsec(primary.key))
      await("joining identity ready") {
        joining.kit.accountSetupReadiness(joining.key) == AccountSetupReadinessFfi.NETWORK_READY
      }
      assertEquals(primary.key, joining.key)
      assertTrue(joining.kit.linkedDevices(joining.key).none { !it.isThisDevice })
      assertTrue(joining.kit.deviceLinkSnapshot(joining.key).prompts.isEmpty())
      await("unrecognized sign-in found on an existing installation") {
        primary.kit.checkSignIns(primary.key).any { it.signedIn }
      }

      joining.kit.startDeviceLink(joining.key)
      await("real device pair comparison") {
        joining.kit.deviceLinkSnapshot(joining.key).newDevice is NewDeviceLinkStateFfi.Comparing &&
          primary.kit.deviceLinkSnapshot(primary.key).prompts.any { it.state is DeviceLinkPromptStateFfi.Comparing }
      }
      assertTrue(primary.kit.deviceLinkActivity(primary.key).orEmpty().isNotEmpty())
      val joiningCode = (joining.kit.deviceLinkSnapshot(joining.key).newDevice as NewDeviceLinkStateFfi.Comparing).code
      val prompt = primary.kit.deviceLinkSnapshot(primary.key).prompts.single { it.state is DeviceLinkPromptStateFfi.Comparing }
      assertEquals(7, joiningCode.size)
      assertEquals(joiningCode, (prompt.state as DeviceLinkPromptStateFfi.Comparing).code)
      joining.kit.confirmDeviceLinkMatch(joining.key)
      primary.kit.linkDevice(primary.key, prompt.promptId, "Remote unlink fixture", false, false)
      await("paired device roster") {
        primary.kit.linkedDevices(primary.key).any { !it.isThisDevice && it.label == "Remote unlink fixture" } &&
          joining.kit.linkedDevices(joining.key).any { !it.isThisDevice }
      }

      for (device in listOf(primary, joining)) {
        val group = checkNotNull(device.kit.deviceSecurityStatus(device.key).deviceGroup)
        assertTrue(group.postQuantum)
        assertEquals(0x0020, group.ciphersuite.toInt())
      }
      val slot = primary.kit.linkedDevices(primary.key).single { !it.isThisDevice }.slotIdHex
      assertEquals(slot, joining.kit.linkedDevices(joining.key).single { it.isThisDevice }.slotIdHex)
      assertTrue(slot != primary.key)

      suspend fun commitRosterChange(stage: String, change: suspend () -> Unit) {
        await(stage) {
          try {
            change()
            true
          } catch (error: MarmotKitException.Refused) {
            if (error.code != "device_group_busy") throw error
            primary.kit.runDueMaintenance(primary.key)
            false
          }
        }
      }
      commitRosterChange("rename linked installation") {
        primary.kit.renameLinkedDevice(primary.key, slot, "Renamed device fixture")
      }
      await("native roster reports the new label") {
        primary.kit.linkedDevices(primary.key).any { it.slotIdHex == slot && it.label == "Renamed device fixture" }
      }
      commitRosterChange("patch one linked-device setting") {
        primary.kit.updateLinkedDeviceSettings(primary.key, slot, null, null, true)
      }
      await("native roster reports sparse settings change") {
        primary.kit.linkedDevices(primary.key).any {
          it.slotIdHex == slot && it.keepWhileInactive && !it.addToAllChats && !it.bringHistory
        }
      }
      // Match MDK's removal fixture: settle target maintenance before taking
      // it offline, so a later target update cannot supersede the removal.
      joining.kit.catchUpAccounts()
      joining.kit.runDueMaintenance(joining.key)
      joining.close()
      await("pairing settled before unlink") {
        try {
          primary.kit.removeLinkedDevice(primary.key, slot)
          true
        } catch (error: MarmotKitException.Refused) {
          if (error.code != "device_link_pending") throw error
          false
        }
      }
      // removeLinkedDevice records intent and may return while the device
      // group still needs a maintenance turn to commit it.
      await("removal committed on primary roster") {
        primary.kit.runDueMaintenance(primary.key)
        primary.kit.linkedDevices(primary.key).none { it.slotIdHex == slot }
      }
      // Reopen the same native account database after the removal is on the
      // relay. Subscribe before runtime start, which reconciles linked-device
      // removals before its account catch-up.
      joining.start(beforeStart = { kit -> events = kit.subscribeEvents() })
      val stream = checkNotNull(events)
      unlinkEvent = async {
        withTimeout(45_000) {
          while (true) {
            when (val event = stream.next() ?: error("MDK event stream ended before unlink")) {
              is MarmotEventFfi.DeviceUnlinked -> if (event.accountIdHex == joining.key) return@withTimeout event
              else -> Unit
            }
          }
          error("unreachable")
        }
      }
      await("persisted remote unlink status") {
        joining.kit.listAccounts().single { it.accountIdHex == joining.key }.unlinked
      }
      assertEquals(joining.key, withTimeout(45_000) { checkNotNull(unlinkEvent).await() }.accountIdHex)
      assertTrue(runCatching { joining.kit.signInAccount(joining.key) }.isFailure)
      val unsigned = JSONObject().put("pubkey", joining.key).put("created_at", 1).put("kind", 1)
        .put("tags", org.json.JSONArray()).put("content", "rejected after remote unlink")
      assertTrue(runCatching { joining.kit.signNostrEvent(joining.key, unsigned.toString()) }.isFailure)

      val outcome = joining.kit.signOutAndWipe(joining.key)
      assertTrue("local cleanup must be reported", outcome.localCleanup.completed)
      assertFalse(joining.kit.listAccounts().any { it.accountIdHex == joining.key })
      assertTrue(primary.kit.listAccounts().single { it.accountIdHex == primary.key }.localSigning)
    } finally {
      unlinkEvent?.cancel()
      events?.close()
      joining.close()
      primary.close()
      root.deleteRecursively()
    }
  }

  @Test fun sparseProfileEditsUseAccountRelaysAndSurviveReopen() = runBlocking {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val relay = InstrumentationRegistry.getArguments().getString("relay")
      ?: error("Pass the fixture WebSocket URL as the relay instrumentation argument")
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "fixture-${UUID.randomUUID()}")
    val owner = Client(File(root, "owner"), relay)
    val reader = Client(File(root, "reader"), relay)
    try {
      owner.start()
      await("profile account ready") {
        owner.kit.accountSetupReadiness(owner.key) == AccountSetupReadinessFfi.NETWORK_READY
      }
      val picture = "https://photos.example.com/avatar.jpg"
      owner.kit.publishUserProfileUsingAccountRelays(owner.key, UserProfileMetadataFfi(
        "original-handle", "Original", "Biography", picture, "https://photos.example.com/banner.jpg",
        "name@example.com", "wallet@example.com",
      ))
      owner.kit.updateUserProfileUsingAccountRelays(owner.key, mapOf(
        "display_name" to "Updated", "banner" to "", "website" to "https://example.com/"
      ))
      val update = checkNotNull(owner.kit.cachedIdentityProjections(listOf(owner.key)).single().profile)
      assertEquals("original-handle", update.name)
      assertEquals("Updated", update.displayName)
      assertEquals("Biography", update.about)
      assertEquals(picture, update.picture)
      assertNull(update.banner)
      assertEquals("name@example.com", update.nip05)
      assertEquals("wallet@example.com", update.lud16)

      reader.start()
      assertNotEquals(owner.key, reader.key)
      val ids = listOf(owner.key, reader.key, owner.key)
      val refreshed = reader.kit.refreshProfiles(reader.key, ids)
      assertEquals(ids, refreshed.map { it.accountIdHex })
      var projection = refreshed.first()
      assertEquals("Updated", projection.resolvedName)
      assertEquals("https://example.com/", projection.website)
      assertEquals(picture, projection.profile?.picture)
      reader.close()
      reader.start()
      projection = reader.kit.cachedIdentityProjections(listOf(owner.key)).single()
      assertEquals("Updated", projection.resolvedName)
      assertEquals("https://example.com/", projection.website)
    } finally {
      try {
        reader.close()
      } finally {
        owner.close()
        root.deleteRecursively()
      }
    }
  }

  @Test fun relayListEditsKeepAnOpenConversationAndLivenessSubscription() = runBlocking {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val relay = checkNotNull(InstrumentationRegistry.getArguments().getString("relay"))
    val second = checkNotNull(InstrumentationRegistry.getArguments().getString("secondRelay"))
    val root = File(instrumentation.targetContext.noBackupFilesDir, "fixture-${UUID.randomUUID()}")
    BoopMarmotModule.initializeBindings(instrumentation.targetContext)
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    try {
      alice.start()
      bob.start()
      for (client in listOf(alice, bob)) {
        await("initial relay lists and KeyPackage") {
          client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY &&
            client.kit.accountRelayLists(client.key).complete
        }
      }
      val direct = alice.kit.startDirectConversation(alice.key, bob.key)
      bob.accept(direct)
      bob.kit.subscribeRelayLiveness(bob.key).use { connection ->
        assertTrue(connection.snapshot().any { it.url.trimEnd('/') == relay.trimEnd('/') })
        bob.kit.openConversationWindow(bob.key, direct, ConversationOpenModeFfi.LATEST, null, 5u, 15_000u).use { window ->
          assertNotNull(window.snapshot())
          val inbox = bob.kit.setAccountInboxRelays(bob.key, listOf(second), listOf(relay))
          assertEquals(listOf(second.trimEnd('/')), inbox.inbox.relays.map { it.trimEnd('/') })
          val nip65 = bob.kit.setAccountNip65Relays(bob.key, listOf(relay, second), listOf(relay, second))
          assertEquals(setOf(relay.trimEnd('/'), second.trimEnd('/')), nip65.nip65.relays.map { it.trimEnd('/') }.toSet())
          withTimeout(20_000) {
            while (checkNotNull(connection.next()).none { it.url.trimEnd('/') == second.trimEnd('/') }) { }
          }
          bob.kit.reconnectRelay(bob.key, second)
          bob.kit.notifyConnectivityRestored()
          val message = "received through an existing conversation after relay edits"
          alice.kit.sendTextWithClientToken(alice.key, direct, message, "while-editing-relays")
          withTimeout(25_000) {
            while (checkNotNull(window.next()).messages.none { it.timeline.plaintext == message }) { }
          }
          window.cancel()
        }
        connection.cancel()
        assertNull(connection.next())
      }
    } finally {
      try { alice.close() } finally {
        bob.close()
        root.deleteRecursively()
      }
    }
  }

  @Test fun blockListPersistsWithoutMessagingAndUpdatesOpenWindows() = runBlocking {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val relay = checkNotNull(InstrumentationRegistry.getArguments().getString("relay"))
    val root = File(instrumentation.targetContext.noBackupFilesDir, "fixture-${UUID.randomUUID()}")
    BoopMarmotModule.initializeBindings(instrumentation.targetContext)
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    try {
      alice.start()
      bob.start()
      for (client in listOf(alice, bob)) {
        await("initial account declarations") {
          client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
        }
      }
      val direct = alice.kit.startDirectConversation(alice.key, bob.key)
      bob.accept(direct)
      val text = "message received before blocking"
      alice.kit.sendTextWithClientToken(alice.key, direct, text, "before-block")
      bob.receives(direct, alice.key, text)
      bob.kit.subscribeBlockedUsers(bob.key).use { blocks ->
        val initial = checkNotNull(blocks.snapshot())
        assertTrue(initial.users.isEmpty())
        bob.kit.openConversationWindow(bob.key, direct, ConversationOpenModeFfi.LATEST, null, 5u, 15_000u).use { window ->
          assertTrue(checkNotNull(window.snapshot()).messages.any { it.timeline.plaintext == text })
          coroutineScope {
            val a = async { bob.kit.blockUser(bob.key, alice.key) }
            val b = async { bob.kit.blockUser(bob.key, alice.key) }
            a.await()
            b.await()
          }
          val updated = withTimeout(15_000) { checkNotNull(blocks.next()) }
          assertTrue(updated.revision > initial.revision)
          assertEquals(alice.key, updated.users.single().publicKey)
          assertTrue(updated.users.single().isPrivate)
          assertTrue(alice.kit.getBlockedUsers(alice.key).isEmpty())
          withTimeout(15_000) {
            while (checkNotNull(window.next()).messages.any { it.timeline.plaintext == text }) { }
          }
          window.cancel()
        }
        val receiver = launch { blocks.next() }
        yield()
        withTimeout(5_000) { receiver.cancelAndJoin() }
      }
      bob.close()
      bob.start(messaging = false)
      bob.kit.subscribeBlockedUsers(bob.key).use { blocks ->
        assertEquals(alice.key, checkNotNull(blocks.snapshot()).users.single().publicKey)
        assertTrue(bob.kit.isUserBlocked(bob.key, alice.key))
        bob.kit.unblockUser(bob.key, alice.key)
        assertTrue(withTimeout(15_000) { checkNotNull(blocks.next()) }.users.isEmpty())
      }
    } finally {
      try { alice.close() } finally {
        bob.close()
        root.deleteRecursively()
      }
    }
  }

  @Test fun directAndGroupUseIndependentDurableAccounts() = runBlocking {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val relay = InstrumentationRegistry.getArguments().getString("relay")
      ?: error("Pass the fixture WebSocket URL as the relay instrumentation argument")
    val blossom = InstrumentationRegistry.getArguments().getString("blossom")
    val fixture = URI(relay)
    Socket().use { it.connect(InetSocketAddress(fixture.host, fixture.port), 4_000) }
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "fixture-${UUID.randomUUID()}")
    try {
      val alice = Client(File(root, "alice"), relay)
      val bob = Client(File(root, "bob"), relay)
      val carol = Client(File(root, "carol"), relay)
      try {
        alice.start()
        bob.start()
        carol.start()
        for (client in listOf(alice, bob, carol)) {
          try {
            await("${client.directory.name} KeyPackage publication") {
              client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
            }
          } catch (error: AssertionError) {
            throw AssertionError("Account readiness: ${client.kit.accountSetupReadiness(client.key)}; relay health: ${client.kit.relayHealth()}", error)
          }
        }

        val available = alice.kit.prewarmGroupMemberKeyPackages(alice.key, listOf(bob.key))
        assertEquals(1uL, available.uniqueMembers)
        val direct = coroutineScope {
          assertNull(alice.kit.existingDirectConversation(alice.key, bob.key))
          val first = async { alice.kit.startDirectConversation(alice.key, bob.key) }
          val second = async { alice.kit.startDirectConversation(alice.key, bob.key) }
          first.await().also { assertEquals(it, second.await()) }
        }
        assertEquals(direct, alice.kit.existingDirectConversation(alice.key, bob.key)?.groupIdHex)
        bob.accept(direct)
        val first = alice.kit.sendTextWithClientToken(alice.key, direct, "hello from Alice", "first-direct-message")
        bob.receives(direct, alice.key, "hello from Alice")
        bob.kit.replyToMessageWithClientToken(bob.key, direct, first.messageIdHex, "reply from Bob", "first-direct-reply")
        alice.receives(direct, bob.key, "reply from Bob")
        alice.kit.reactToMessage(alice.key, direct, first.messageIdHex, "👍")
        await("authenticated reaction") {
          bob.kit.messages(bob.key, direct, 30u, listOf(7uL)).any { it.sender == alice.key && it.plaintext == "👍" }
        }
        alice.kit.editMessage(alice.key, direct, first.messageIdHex, "edited by Alice")
        await("edit history") { bob.kit.messageEditHistory(bob.key, direct, first.messageIdHex, null, null, 20u).versions.isNotEmpty() }
        bob.kit.chatListRow(bob.key, direct)?.lastMessage?.let { waitForNextTimelineSecond(it.timelineAt) }
        val applicationEvent = """{"latitude":0,"longitude":0}"""
        suspend fun sendLocation() = alice.kit.sendCustomEventToMembersWithClientToken(
          alice.key, direct, 24883uL, emptyList(), applicationEvent, listOf(alice.key, bob.key), "location-1"
        )
        val location = sendLocation()
        assertEquals(location, sendLocation())
        bob.receives(direct, alice.key, applicationEvent)
        await("location becomes the latest chat preview") {
          bob.kit.chatList(bob.key, false).single { it.groupIdHex == direct }
            .lastMessage?.kind == 24883uL
        }
        bob.kit.openConversationWindow(bob.key, direct, ConversationOpenModeFfi.AUTOMATIC, null, 30u, 15_000u).use { window ->
          await("application event in conversation projection") {
            window.snapshot()?.messages?.any { it.timeline.kind == 24883uL && it.timeline.plaintext == applicationEvent } == true
          }
        }
        assertEquals(EncryptedMediaVersionFfi.V2, alice.kit.groupDetails(alice.key, direct).group.encryptedMedia.version)
        verifyWindowDelta(alice, bob, direct)
        if (blossom != null) mediaRoundTrip(alice, bob, direct, blossom, first.messageIdHex)

        alice.close()
        bob.close()
        alice.start()
        bob.start()
        bob.kit.openConversationWindow(bob.key, direct, ConversationOpenModeFfi.AUTOMATIC, null, 30u, 15_000u).use { window ->
          assertNotNull(window.snapshot())
        }
        bob.receives(direct, alice.key, "hello from Alice")
        val afterRestart = "after process-independent runtime restart"
        alice.kit.sendTextWithClientToken(alice.key, direct, afterRestart, "after-restart")
        bob.kit.catchUpAccounts()
        try {
          bob.receives(direct, alice.key, afterRestart)
        } catch (error: AssertionError) {
          val sender = alice.kit.groupDetails(alice.key, direct).mlsState
          val recipient = bob.kit.groupDetails(bob.key, direct).mlsState
          val status = alice.kit.localSendStatus(alice.key, direct, "after-restart")
          throw AssertionError("Restart sender ${sender.lifecycleState} epoch ${sender.epoch}; recipient ${recipient.lifecycleState} epoch ${recipient.epoch}; send status $status", error)
        }

        val created = checkNotNull(alice.kit.createGroupWithOptionsDetailed(
          alice.key, "Fixture group", listOf(bob.key, carol.key),
          CreateGroupOptionsFfi("Integration fixture", null, 0uL, listOf(carol.key)),
        ).created)
        val group = created.groupIdHex
        assertTrue(created.chatListRow.conversationCreatedAt > 0uL)
        bob.accept(group)
        carol.accept(group)
        assertTrue(carol.kit.groupManagementState(carol.key, group).isSelfAdmin)
        assertFalse(bob.kit.groupManagementState(bob.key, group).isSelfAdmin)
        for (client in listOf(alice, bob, carol)) {
          assertFalse(client.kit.timelineMessages(client.key, latestTimeline(group)).messages.any {
            it.groupSystem?.systemType == "group_renamed"
          })
        }
        assertEquals("encrypted-media-v2", alice.kit.groupDetails(alice.key, group).group.encryptedMedia.mediaFormat)
        alice.kit.sendTextWithClientToken(alice.key, group, "hello group", "first-group-message")
        bob.receives(group, alice.key, "hello group")
        carol.receives(group, alice.key, "hello group")
        val announcement = """{"version":2,"call":"fixture-call"}"""
        val kinds = listOf(24884uL)
        val previewBefore = carol.kit.chatList(carol.key, false).single { it.groupIdHex == group }
        val presenceWindow = GroupCallWindow("fixture", carol.kit.subscribeMessages(carol.key, group, 64u, kinds)) {
          carol.kit.messages(carol.key, group, 64u, kinds)
        }
        try {
          assertEquals(emptyList<Any>(), presenceWindow.initial()["announcements"])
          alice.kit.sendCustomEvent(alice.key, group, 24884uL, emptyList(), announcement)
          val update = withTimeout(15_000) { presenceWindow.next() }
          val rows = update?.get("announcements") as? List<*>
          assertTrue(rows.orEmpty().filterIsInstance<Map<*, *>>().any {
            it["sender"] == alice.key && it["text"] == announcement
          })
          // The raw timeline contains both events. Exercise the actual chat
          // projection and search, independently of same-second ID ordering.
          val conversation = ConversationWindow(carol.kit.openConversationWindow(
            carol.key, group, ConversationOpenModeFfi.LATEST, null, 30u, 15_000u,
          ))
          try {
            val chat = (checkNotNull(conversation.initial())["messages"] as List<*>)
              .filterIsInstance<Map<*, *>>()
            assertTrue(chat.any { it["text"] == "hello group" })
            assertFalse(chat.any { it["eventKind"] == 24884 || it["text"] == announcement })
          } finally { conversation.stop() }
          val page = carol.kit.timelineMessages(carol.key, latestTimeline(group).copy(limit = 30u))
          assertTrue(page.messages.any { it.kind == 24884uL })
          val hits = (conversationSearchPage(page)["rows"] as List<*>).filterIsInstance<Map<*, *>>()
          assertEquals(listOf("hello group"), hits.map { it["text"] })
          val previewAfter = carol.kit.chatList(carol.key, false).single { it.groupIdHex == group }
          assertEquals(previewBefore.lastMessage?.messageIdHex, previewAfter.lastMessage?.messageIdHex)
          assertEquals(previewBefore.unreadCount, previewAfter.unreadCount)
        } finally {
          presenceWindow.stop()
        }
        val mention = "Hello nostr:${checkNotNull(alice.kit.npub(bob.key))}"
        alice.kit.sendTextWithClientToken(alice.key, group, mention, "group-mention")
        bob.receives(group, alice.key, mention)
        val mentioned = bob.kit.messages(bob.key, group, 30u, null)
          .single { it.plaintext == mention }
        assertTrue(mentioned.tags.any { it.values.take(2) == listOf("p", bob.key) })
        val target = bob.kit.messages(bob.key, group, 30u, null)
          .single { it.plaintext == "hello group" }.messageIdHex
        bob.kit.reportMessage(bob.key, group, target, ReportReasonFfi.SPAM, "")
        await("group report with authenticated reporter") {
          alice.kit.contentReports(alice.key, group, target, null, 10u).reports.any {
            it.reason == ReportReasonFfi.SPAM && it.reporter == bob.key
          }
        }
        if (blossom?.startsWith("https://") == true) groupPhotoRoundTrip(alice, bob, group)

        val chatPreview = ChatListWindow(bob.kit.openChatListQueryWindow(
          bob.key, ChatListViewQueryFfi(ChatListViewFfi.CHATS, emptyList()), 40u,
        ))
        try {
          assertNotNull(chatPreview.initial())
          alice.kit.updateGroupProfile(alice.key, group, "Renamed group", "New description")
          await("canonical group profile") { bob.kit.groupDetails(bob.key, group).group.name == "Renamed group" }
          withTimeout(15_000) {
            while (true) {
              val update = checkNotNull(chatPreview.next())
              val rows = update["rows"] as? List<*>
              val row = rows.orEmpty().filterIsInstance<Map<*, *>>().firstOrNull { it["id"] == group }
              val preview = row?.get("preview") as? Map<*, *>
              val system = preview?.get("system") as? Map<*, *>
              if (system?.get("type") == "group_renamed") {
                assertEquals("Renamed group", system["name"])
                break
              }
            }
          }
        } finally {
          chatPreview.stop()
        }
        alice.kit.promoteAdmin(alice.key, group, bob.key)
        await("canonical admin promotion") { bob.kit.groupManagementState(bob.key, group).isSelfAdmin }
        concurrentProfileUpdates(alice, bob, group)
        alice.kit.demoteAdmin(alice.key, group, bob.key)
        await("canonical admin demotion") { !bob.kit.groupManagementState(bob.key, group).isSelfAdmin }
        alice.kit.demoteAdmin(alice.key, group, carol.key)
        await("founding admin demotion") { !carol.kit.groupManagementState(carol.key, group).isSelfAdmin }
        alice.kit.removeMembers(alice.key, group, listOf(carol.key))
        await("removed membership") { carol.kit.groupDetails(carol.key, group).group.selfMembership == SelfMembershipFfi.REMOVED }
        alice.kit.sendTextWithClientToken(alice.key, group, "after removal", "after-removal")
        bob.receives(group, alice.key, "after removal")
        assertFalse(carol.kit.messages(carol.key, group, 30u, null).any { it.plaintext == "after removal" })
        carol.close()
        verifyNewGroupMember(alice, group, File(root, "david"), relay)
        groupPoll(alice, bob, group)
        val secondAlice = Client(File(root, "alice-linked"), relay)
        try {
          secondAlice.start(alice.kit.revealNsec(alice.key))
          assertEquals(alice.key, secondAlice.key)
          linkDevice(alice, secondAlice)
        } finally {
          secondAlice.close()
        }
        bob.close()
        alice.kit.sendTextWithClientToken(alice.key, direct, "delivered after offline interval", "offline-recipient")
        bob.start()
        bob.kit.catchUpAccounts()
        bob.receives(direct, alice.key, "delivered after offline interval")

        val declined = alice.kit.createGroupDetailed(alice.key, "Declined fixture", listOf(bob.key), null)
          .created?.groupIdHex ?: error("Could not create decline fixture")
        val smallGroup = ConversationWindow(alice.kit.openConversationWindow(
          alice.key, declined, ConversationOpenModeFfi.LATEST, null, 3u, 15_000u,
        ))
        try {
          val header = checkNotNull(smallGroup.initial())
          assertEquals("Declined fixture", header["title"])
          assertNull(header["peer"])
        } finally {
          smallGroup.stop()
        }
        await("declinable Welcome") {
          bob.kit.chatList(bob.key, false).any { it.groupIdHex == declined && it.pendingConfirmation }
        }
        val requestText = "Message before accepting"
        alice.kit.sendTextWithClientToken(alice.key, declined, requestText, "pending-invitation-message")
        bob.receives(declined, alice.key, requestText)
        val pending = ConversationWindow(bob.kit.openConversationWindow(
          bob.key, declined, ConversationOpenModeFfi.LATEST, null, 12u, 15_000u,
        ))
        try {
          val snapshot = checkNotNull(pending.initial())
          assertEquals(true, snapshot["invited"])
          assertEquals(false, snapshot["canSend"])
          val rows = snapshot["messages"] as List<*>
          assertTrue(rows.any { (it as? Map<*, *>)?.get("text") == requestText })
        } finally {
          pending.stop()
        }
        bob.kit.declineGroupInvite(bob.key, declined)
        await("declined invitation left the inbox") {
          bob.kit.chatList(bob.key, false).none { it.groupIdHex == declined && it.pendingConfirmation }
        }

        val threadText = "Thread reply fixture"
        alice.kit.sendThreadMessage(alice.key, group, target, threadText, emptyList(), emptyList())
        bob.receives(group, alice.key, threadText)
        val thread = bob.kit.timelineMessages(bob.key, latestTimeline(group, threadText)).messages.single()
        assertEquals(target, thread.replyToMessageIdHex)
        assertEquals(target, thread.thread?.rootMessageIdHex)
        assertEquals(target, thread.thread?.parentMessageIdHex)

        bob.kit.leaveGroup(bob.key, group)
        await("authenticated leave") {
          alice.kit.groupDetails(alice.key, group).members.none { it.memberIdHex == bob.key }
        }
        alice.kit.enableGroupDisbanding(alice.key, group)
        await("authenticated disbanding policy") { alice.kit.groupManagementState(alice.key, group).canDisband }
        alice.kit.disbandGroup(alice.key, group)
        await("disbanded group state") {
          alice.kit.groupDetails(alice.key, group).mlsState.lifecycleState == GroupLifecycleStateFfi.DISBANDED
        }
      } finally {
        for (client in listOf(carol, bob, alice)) client.close()
      }
    } finally {
      root.deleteRecursively()
    }
  }

  @Test fun chatMutesAndManualPinOrderSurviveRestart() = runBlocking {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val relay = checkNotNull(InstrumentationRegistry.getArguments().getString("relay"))
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "chat-management-${UUID.randomUUID()}")
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    try {
      for (client in listOf(alice, bob)) {
        client.start()
        await("${client.directory.name} KeyPackage publication") {
          client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
        }
      }
      val direct = alice.kit.startDirectConversation(alice.key, bob.key)
      bob.accept(direct)
      suspend fun create(name: String) = checkNotNull(
        alice.kit.createGroupDetailed(alice.key, name, listOf(bob.key), null).created,
      ).groupIdHex
      val first = create("First group")
      val hidden = create("Hidden from the visible order")
      val newPin = create("Newly pinned")
      val removed = create("Unpinned during drag")
      fun pins() = alice.kit.chatList(alice.key, true).filter { it.pinned }.map { it.groupIdHex }

      for (group in listOf(direct, hidden, first, removed)) alice.kit.setChatPinned(alice.key, group, true)
      assertEquals(listOf(removed, first, hidden, direct), pins())
      alice.kit.setChatPinned(alice.key, newPin, true)
      alice.kit.setChatPinned(alice.key, removed, false)
      reorderPinnedChats(alice.kit, alice.key, listOf(direct, removed, first))
      val expected = listOf(newPin, direct, hidden, first)
      assertEquals(expected, pins())
      assertTrue(runCatching { reorderPinnedChats(alice.kit, alice.key, listOf(first, first)) }.isFailure)
      assertEquals(expected, pins())

      val deadline = System.currentTimeMillis() + 3_000
      assertEquals(deadline, alice.kit.setChatMuted(alice.key, direct, deadline).mutedUntilMs)
      assertTrue(alice.kit.setChatMuted(alice.key, first, null).muted)
      alice.kit.setChatNotificationMode(alice.key, first, ChatNotificationModeFfi.DIRECT_MENTIONS_ONLY)
      assertTrue(alice.kit.chatNotificationSettings(alice.key, first).muted)
      assertEquals(deadline.toDouble(), groupDocument(alice.kit, alice.key, direct)["mutedUntilMs"])
      assertNull(groupDocument(alice.kit, alice.key, first)["mutedUntilMs"])
      val message = "Incoming message must preserve pinned order"
      bob.kit.sendTextWithClientToken(bob.key, direct, message, UUID.randomUUID().toString())
      alice.receives(direct, bob.key, message)
      assertEquals(expected, pins())

      alice.close()
      alice.start()
      assertEquals(expected, pins())
      await("timed mute expires") { !alice.kit.chatNotificationSettings(alice.key, direct).muted }
      assertEquals(false, groupDocument(alice.kit, alice.key, direct)["muted"])
      assertTrue(alice.kit.chatNotificationSettings(alice.key, first).muted)
      alice.kit.clearChatMuted(alice.key, first)
      assertFalse(alice.kit.chatNotificationSettings(alice.key, first).muted)
      assertEquals("direct_mentions_only", groupDocument(alice.kit, alice.key, first)["notificationMode"])
      assertTrue(alice.kit.accountSelectedRelaysOnly(alice.key))
      alice.kit.subscribeNotificationEvents().use { events ->
        val catchUp = alice.kit.catchUpAccountsWithId()
        withTimeout(30_000L) {
          while (true) {
            val event = checkNotNull(events.nextEvent())
            if (event is NotificationSubscriptionEventFfi.DrainedThrough && event.catchUpId == catchUp) break
          }
        }
      }
    } finally {
      bob.close()
      alice.close()
      root.deleteRecursively()
    }
    Unit
  }

  @Test fun openLaterDeliversOnceWithReplyContextInDirectAndGroupChats() = runBlocking {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val relay = checkNotNull(InstrumentationRegistry.getArguments().getString("relay"))
    BoopMarmotModule.initializeBindings(context)
    val root = File(context.noBackupFilesDir, "open-later-${UUID.randomUUID()}")
    val alice = Client(File(root, "alice"), relay)
    val bob = Client(File(root, "bob"), relay)
    val carol = Client(File(root, "carol"), relay)
    val clients = listOf(alice, bob, carol)
    try {
      for (client in clients) {
        client.start()
        await("${client.directory.name} KeyPackage publication") {
          client.kit.accountSetupReadiness(client.key) == AccountSetupReadinessFfi.NETWORK_READY
        }
      }
      val direct = alice.kit.startDirectConversation(alice.key, bob.key)
      bob.accept(direct)
      verifyOpenLaterDelivery(alice, listOf(bob), direct)

      val group = checkNotNull(alice.kit.createGroupDetailed(
        alice.key, "Open Later fixture", listOf(bob.key, carol.key), null,
      ).created).groupIdHex
      bob.accept(group)
      carol.accept(group)
      verifyOpenLaterDelivery(alice, listOf(bob, carol), group)
    } finally {
      for (client in clients.asReversed()) client.close()
      root.deleteRecursively()
    }
    Unit
  }

  private suspend fun verifyOpenLaterDelivery(sender: Client, recipients: List<Client>, group: String) {
    val parentText = "Open Later reply target"
    val parent = sender.kit.sendTextWithClientToken(sender.key, group, parentText, UUID.randomUUID().toString())
    for (recipient in recipients) recipient.receives(group, sender.key, parentText)
    val body = """{"v":1,"sealed":"opaque-open-later-fixture"}"""
    val token = UUID.randomUUID().toString()
    val tags = listOf(listOf("e", parent.messageIdHex, "", "reply"))
    suspend fun submit() = sender.kit.sendCustomEventToMembersWithClientToken(
      sender.key, group, 24881uL, tags, body, listOf(sender.key) + recipients.map { it.key }, token
    )
    val accepted = submit()
    val retried = submit()
    assertEquals(accepted.messageIdHex, retried.messageIdHex)
    for (recipient in recipients) {
      recipient.receivesApplicationEvent(group, sender.key, 24881uL, body, accepted.messageIdHex, parent.messageIdHex)
    }
  }

  private suspend fun verifyWindowDelta(sender: Client, recipient: Client, group: String) {
    val marker = "read marker fixture"
    sender.kit.sendTextWithClientToken(sender.key, group, marker, "read-marker-fixture")
    recipient.receives(group, sender.key, marker)
    val lastRead = recipient.kit.timelineMessages(recipient.key, latestTimeline(group, marker)).messages.single()
    val marked = recipient.kit.markTimelineMessageRead(recipient.key, group, lastRead.messageIdHex)
    assertEquals(lastRead.messageIdHex, marked?.lastReadMessageIdHex)
    // Keep the next send past the read marker even when the relay fixture can
    // deliver multiple messages within the same protocol timestamp second.
    waitForNextTimelineSecond(lastRead.timelineAt)
    val seed = "unread prefetch fixture"
    sender.kit.sendTextWithClientToken(sender.key, group, seed, "unread-prefetch-fixture")
    recipient.receives(group, sender.key, seed)
    await("projected unread marker before speculative open") {
      recipient.kit.chatListRow(recipient.key, group)?.firstUnreadMessageIdHex != null
    }
    val before = checkNotNull(recipient.kit.chatListRow(recipient.key, group))
    assertNotNull(before.firstUnreadMessageIdHex)
    val handle = recipient.kit.openConversationWindow(recipient.key, group, ConversationOpenModeFfi.LATEST, null, 3u, 15_000u)
    val window = ConversationWindow(handle)
    try {
      val initial = checkNotNull(window.initial())
      assertEquals(sender.key, initial["peer"])
      assertEquals(true, initial["atTail"])
      assertEquals(before.firstUnreadMessageIdHex, initial["firstUnread"])
      val afterOpen = checkNotNull(recipient.kit.chatListRow(recipient.key, group))
      assertEquals(before.lastReadMessageIdHex, afterOpen.lastReadMessageIdHex)
      assertEquals(before.unreadCount, afterOpen.unreadCount)
      val initialRows = initial["messages"] as List<*>
      assertEquals(3, initialRows.size)
      val body = "new message for the bounded window"
      sender.kit.sendTextWithClientToken(sender.key, group, body, "window-delta-proof")
      val next = withTimeout(35_000) {
        var projected = checkNotNull(window.next())
        while ((projected["messages"] as List<*>).filterIsInstance<Map<*, *>>().none { it["text"] == body }) {
          projected = checkNotNull(window.next())
        }
        projected
      }
      assertEquals(3, (next["messages"] as List<*>).size)
      assertNotNull(next["firstUnread"])
      val afterArrival = checkNotNull(recipient.kit.chatListRow(recipient.key, group))
      assertEquals(before.lastReadMessageIdHex, afterArrival.lastReadMessageIdHex)
      assertEquals(before.unreadCount + 1uL, afterArrival.unreadCount)
      val delta = checkNotNull(windowDelta(initial, next))
      assertEquals(listOf(body), (delta["changed"] as List<*>).filterIsInstance<Map<*, *>>().map { it["text"] })
      assertEquals(3, (delta["order"] as List<*>).size)
    } finally {
      window.stop()
    }
  }

  private suspend fun concurrentProfileUpdates(alice: Client, bob: Client, group: String) = coroutineScope {
    await("both group views stabilized before concurrent changes") {
      listOf(alice, bob).all { it.kit.groupDetails(it.key, group).mlsState.lifecycleState == GroupLifecycleStateFfi.STABLE }
    }
    val first = async { runCatching { alice.kit.updateGroupProfile(alice.key, group, "Alice update", null) } }
    val second = async { runCatching { bob.kit.updateGroupProfile(bob.key, group, "Bob update", null) } }
    val outcomes = listOf(first.await(), second.await())
    assertTrue(outcomes.any { it.isSuccess })
    await("group converged after competing mutations") {
      val a = alice.kit.groupDetails(alice.key, group)
      val b = bob.kit.groupDetails(bob.key, group)
      a.mlsState.lifecycleState == GroupLifecycleStateFfi.STABLE &&
        b.mlsState.lifecycleState == GroupLifecycleStateFfi.STABLE &&
        a.mlsState.epoch == b.mlsState.epoch &&
        a.group.name == b.group.name &&
        a.group.name in listOf("Alice update", "Bob update")
    }
  }

  private suspend fun groupPoll(alice: Client, bob: Client, group: String) {
    val question = "Which option?"
    val tags = listOf(listOf("boop-send-nonce", "1".repeat(64)))
    suspend fun submit() = alice.kit.submitTaggedPoll(alice.key, group, question, listOf("First", "Second"),
      PollTypeFfi.SINGLE_CHOICE, null, tags, "group-poll")
    val accepted = submit()
    val replay = submit()
    assertEquals(accepted.messageIdHex, replay.messageIdHex)
    verifyPollVoting(alice, bob, group, accepted.messageIdHex, question)
  }

  private suspend fun verifyPollVoting(alice: Client, bob: Client, group: String, message: String, question: String) {
    val query = TimelineMessageQueryFfi(group, null, null, null, null, cursorGroupId = null,
      before = null, beforeMessageId = null, after = null, afterMessageId = null, limit = 40u)
    await("encrypted poll projection") {
      bob.kit.timelineMessages(bob.key, query).messages.any { it.poll?.question == question }
    }
    val pollRow = bob.kit.timelineMessages(bob.key, query).messages.single { it.poll?.question == question }
    assertEquals(message, pollRow.messageIdHex)
    val option = checkNotNull(pollRow.poll).options.first()
    bob.kit.castPollVote(bob.key, group, pollRow.messageIdHex, listOf(option.id))
    await("encrypted poll result") {
      alice.kit.timelineMessages(alice.key, query).messages.single { it.poll?.question == question }
        .poll?.options?.any { it.id == option.id && it.votes == 1uL } == true
    }
    bob.kit.withdrawPollVote(bob.key, group, pollRow.messageIdHex)
    await("encrypted vote withdrawal") {
      alice.kit.timelineMessages(alice.key, query).messages.single { it.poll?.question == question }
        .poll?.participants == 0uL
    }
  }

  private suspend fun verifyNewGroupMember(admin: Client, group: String, directory: File, relay: String) {
    val invitee = Client(directory, relay)
    try {
      invitee.start()
      await("late invitee KeyPackage publication") {
        invitee.kit.accountSetupReadiness(invitee.key) == AccountSetupReadinessFfi.NETWORK_READY
      }
      val kit = admin.kit
      val account = admin.key
      // Warm both read paths before sampling the local worker and projection cost.
      groupDocument(kit, account, group)
      rosterDocument(kit, account, group)
      val rosterTimes = mutableListOf<Long>()
      val priorTimes = mutableListOf<Long>()
      repeat(15) {
        val before = System.nanoTime()
        groupDocument(kit, account, group)
        groupDiagnostics(kit, account, group)
        kit.groupCommitDelivery(account, group)
        priorTimes += System.nanoTime() - before
        val after = System.nanoTime()
        rosterDocument(kit, account, group)
        rosterTimes += System.nanoTime() - after
      }
      android.util.Log.i("BoopGroupProjection", "previous five reads: ${priorTimes.sorted()[7] / 1000} us; roster read: ${rosterTimes.sorted()[7] / 1000} us (median, n=15)")
      val read = suspend { rosterDocument(admin.kit, admin.key, group) }
      val state = GroupStateWindow("group-test", admin.kit.subscribeGroupState(admin.key, group), read(), "groupRoster", read)
      fun roster(snapshot: Document): Set<Any?> {
        val details = snapshot["details"] as Map<*, *>
        return (details["members"] as List<*>).filterIsInstance<Map<*, *>>().map { it["id"] }.toSet()
      }
      val initial = checkNotNull(state.initial())
      assertEquals("0", initial["sequence"])
      assertFalse(roster(initial).contains(invitee.key))
      val initialRevision = ((initial["details"] as Map<*, *>)["revision"] as String).toULong()
      try {
        val result = admin.kit.inviteMembersWithPlan(admin.key, group, listOf(invitee.key), emptyList())
        val outcome = result.invite.memberOutcomes.single { it.accountIdHex == invitee.key }
        assertEquals(MemberResolutionStatusFfi.SELECTED, outcome.status)
        invitee.accept(group)
        await("Welcome acknowledged by relay") {
          val report = invitationReport(admin.kit, admin.key, group)
          (report["deliveries"] as List<*>).filterIsInstance<Map<*, *>>()
            .any { it["account"] == invitee.key && it["status"] == "relay_accepted" }
        }
        val message = "hello after joining the group"
        admin.kit.sendTextWithClientToken(admin.key, group, message, "late-member-message")
        invitee.receives(group, admin.key, message)
        withTimeout(15_000) {
          while (true) {
            val next = checkNotNull(state.next())
            assertEquals("group-test", next["generation"])
            if (roster(next).contains(invitee.key)) {
              assertTrue(((next["details"] as Map<*, *>)["revision"] as String).toULong() > initialRevision)
              val settings = groupDocument(admin.kit, admin.key, group)
              val member = (settings["members"] as List<*>).filterIsInstance<Map<*, *>>().single { it["id"] == invitee.key }
              assertEquals(true, member["canRemove"])
              assertEquals(false, member["admin"])
              break
            }
          }
        }
      } finally { state.stop() }
    } finally {
      invitee.close()
    }
  }

  private suspend fun groupPhotoRoundTrip(admin: Client, member: Client, group: String) {
    val bitmap = Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888)
    val jpeg = try {
      bitmap.eraseColor(0xff3050b0.toInt())
      ByteArrayOutputStream().use { bytes ->
        assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 85, bytes))
        bytes.toByteArray()
      }
    } finally {
      bitmap.recycle()
    }
    admin.kit.updateGroupImage(admin.key, group, jpeg, "image/jpeg")
    await("authenticated group photo change") {
      member.kit.groupDetails(member.key, group).group.imageHashHex != null
    }
    assertArrayEquals(jpeg, member.kit.downloadGroupBlossomImage(member.key, group))
  }

  private suspend fun linkDevice(primary: Client, joining: Client) {
    joining.kit.startDeviceLink(joining.key)
    await("device emoji verification") {
      joining.kit.deviceLinkSnapshot(joining.key).newDevice is NewDeviceLinkStateFfi.Comparing &&
        primary.kit.deviceLinkSnapshot(primary.key).prompts.any { it.state is DeviceLinkPromptStateFfi.Comparing }
    }
    val joiningCode = (joining.kit.deviceLinkSnapshot(joining.key).newDevice as NewDeviceLinkStateFfi.Comparing).code
    val prompt = primary.kit.deviceLinkSnapshot(primary.key).prompts.single { it.state is DeviceLinkPromptStateFfi.Comparing }
    assertEquals(joiningCode, (prompt.state as DeviceLinkPromptStateFfi.Comparing).code)
    joining.kit.confirmDeviceLinkMatch(joining.key)
    primary.kit.linkDevice(primary.key, prompt.promptId, "Second fixture device", false, false)
    await("linked devices visible") {
      primary.kit.linkedDevices(primary.key).any { !it.isThisDevice && it.label == "Second fixture device" } &&
        joining.kit.linkedDevices(joining.key).any { !it.isThisDevice }
    }
    val slot = primary.kit.linkedDevices(primary.key).single { !it.isThisDevice }.slotIdHex
    await("device link settled before removal") {
      try {
        primary.kit.removeLinkedDevice(primary.key, slot)
        true
      } catch (error: MarmotKitException.Refused) {
        if (error.code != "device_link_pending") throw error
        false
      }
    }
    await("linked device removed") {
      primary.kit.linkedDevices(primary.key).none { it.slotIdHex == slot }
    }
  }

  private suspend fun mediaRoundTrip(sender: Client, recipient: Client, group: String, blossom: String, directReply: String) {
    val fixture = URI(blossom).let { it.scheme == "http" && it.host == "127.0.0.1" }
    fun fixtureCall(path: String, method: String = "GET", field: String = "gets", origin: String = blossom): Int {
      val connection = URI("$origin/_fixture/$path").toURL().openConnection() as HttpURLConnection
      try {
        connection.connectTimeout = 3_000
        connection.readTimeout = 3_000
        connection.requestMethod = method
        if (path != "stats") {
          assertEquals(204, connection.responseCode)
          return 0
        }
        return JSONObject(connection.inputStream.bufferedReader().use { it.readText() }).getInt(field)
      } finally { connection.disconnect() }
    }
    val before = if (fixture) fixtureCall("stats") else 0
    val payload = ByteArray(1024 * 1024 + 17).also(java.security.SecureRandom()::nextBytes)
    val path = File(sender.directory, "fixture.bin").apply { writeBytes(payload) }
    val caption = "Encrypted document fixture"
    val staged = File(sender.directory, "fixture.stage")
    val stageKey = "32".repeat(32)
    assertEquals(payload.size.toULong(), sender.stageOutgoingFile(path.canonicalPath, staged.canonicalPath, stageKey))
    assertTrue(!payload.contentEquals(staged.readBytes()))
    assertTrue(path.delete())
    sender.close()
    sender.start()
    val inputs = listOf(MediaFileUploadAttachmentRequestFfi(
      sourcePath = staged.canonicalPath, expectedSize = payload.size.toULong(),
      fileName = path.name, mediaType = "application/octet-stream", dim = null, thumbhash = null,
    ))
    val tags = listOf(mediaMetadata(0, payload.size.toULong(), null, emptyList(), "file"),
      listOf("e", directReply, "", "reply"))
    val request = MediaFileUploadRequestFfi(inputs, caption, true, null, tags)
    val beforePuts = if (fixture) fixtureCall("stats", field = "puts") else 0
    val wrongKey = "27".repeat(32)
    suspend fun submit(request: MediaFileUploadRequestFfi, token: String, key: String = stageKey) =
      MediaFileTransferControlFfi.sealedUpload(mapOf(staged.canonicalPath to key), listOf(blossom), false).use { control ->
        sender.kit.uploadMediaFilesWithClientToken(sender.key, group, request, control, token)
      }
    assertTrue(runCatching { submit(request, "invalid-stage-key", wrongKey) }.isFailure)
    assertNull(sender.kit.localSendStatus(sender.key, group, "invalid-stage-key"))
    if (fixture) assertEquals(beforePuts, fixtureCall("stats", field = "puts"))
    recipient.kit.chatListRow(recipient.key, group)?.lastMessage?.let { waitForNextTimelineSecond(it.timelineAt) }
    val sent = submit(request, "fixture-media")
    val queuedAcceptance = checkNotNull(sent.acceptance)
    assertNotNull(sender.kit.localSendStatus(sender.key, group, "fixture-media"))
    val replay = submit(request, "fixture-media")
    assertEquals(queuedAcceptance.messageIdHex, checkNotNull(replay.acceptance).messageIdHex)
    assertEquals(sent.upload.attachments.map { it.reference.ciphertextSha256 },
      replay.upload.attachments.map { it.reference.ciphertextSha256 })
    assertTrue(runCatching { submit(request, "fixture-media", wrongKey) }.isFailure)
    assertTrue(runCatching { submit(request.copy(caption = "different"), "fixture-media") }.isFailure)
    if (fixture) assertEquals(beforePuts + 1, fixtureCall("stats", field = "puts"))
    val secondary = InstrumentationRegistry.getArguments().getString("secondBlossom")
    if (fixture && secondary != null) {
      require(URI(secondary).host == "127.0.0.1" && secondary != blossom)
      val servers = listOf(blossom, secondary)
      val keys = mapOf(staged.canonicalPath to stageKey)
      val uploadOnly = request.copy(send = false, caption = null, messageTags = emptyList())
      suspend fun upload(mirror: Boolean) = MediaFileTransferControlFfi.sealedUpload(keys, servers, mirror).use { control ->
        sender.kit.uploadMediaFiles(sender.key, group, uploadOnly, control).attachments.single().reference.ciphertextSha256
      }
      val previous = fixtureCall("stats", field = "puts", origin = secondary)
      val mirrored = upload(true)
      assertEquals(beforePuts + 2, fixtureCall("stats", field = "puts"))
      assertEquals(previous + 1, fixtureCall("stats", field = "puts", origin = secondary))
      fun hasBlob(base: String, digest: String): Boolean {
        val connection = URI("$base/$digest").toURL().openConnection() as HttpURLConnection
        return try {
          connection.requestMethod = "HEAD"
          connection.connectTimeout = 3000
          connection.readTimeout = 3000
          connection.responseCode == 200
        } finally { connection.disconnect() }
      }
      assertTrue(hasBlob(blossom, mirrored) && hasBlob(secondary, mirrored))
      val attempts = fixtureCall("stats", field = "attempts")
      fixtureCall("reject", "POST")
      val fallback = try { upload(false) } finally { fixtureCall("accept", "POST") }
      assertTrue(fixtureCall("stats", field = "attempts") > attempts)
      assertEquals(previous + 2, fixtureCall("stats", field = "puts", origin = secondary))
      assertTrue(hasBlob(secondary, fallback))
      assertFalse(hasBlob(blossom, fallback))
    }
    assertTrue(staged.delete())
    recipient.receives(group, sender.key, caption)
    val row = recipient.kit.timelineMessages(recipient.key, TimelineMessageQueryFfi(group, caption, null, null, null,
      cursorGroupId = null, before = null, beforeMessageId = null, after = null, afterMessageId = null, limit = 30u)).messages.single()
    assertEquals(queuedAcceptance.messageIdHex, row.messageIdHex)
    await("file becomes the latest chat preview") {
      recipient.kit.chatListRow(recipient.key, group)?.lastMessage?.messageIdHex == row.messageIdHex
    }
    val preview = checkNotNull(recipient.kit.chatList(recipient.key, false)
      .single { it.groupIdHex == group }.lastMessage)
    assertEquals(row.messageIdHex, preview.messageIdHex)
    for (client in listOf(sender, recipient)) {
      val copies = client.kit.timelineMessages(client.key, latestTimeline(group, caption)).messages
      assertEquals(listOf(queuedAcceptance.messageIdHex), copies.map { it.messageIdHex })
    }
    assertEquals(ChatListAttachmentKindFfi.FILE, preview.attachmentKind)
    assertEquals(1u, preview.attachmentCount)
    assertEquals(directReply, row.replyToMessageIdHex)
    val attachment = row.media.single() as MediaAttachmentOutcomeFfi.Accepted
    assertEquals(listOf("boop-media", "0", payload.size.toString(), "", "", "file"),
      row.tags.single { it.values.first() == "boop-media" }.values)
    assertEquals(EncryptedMediaVersionFfi.V2, attachment.reference.version)
    assertNotEquals(attachment.reference.plaintextSha256, attachment.reference.ciphertextSha256)
    val target = AttachmentLocalTargetFfi(row.messageIdHex, checkNotNull(row.sourceMessageIdHex), attachment.attachmentIndex)
    repeat(5) {
      assertEquals(AttachmentTransferStateFfi.NOT_REQUESTED,
        recipient.kit.attachmentTransferSnapshot(recipient.key, group, listOf(target)).items.single().state)
      delay(250)
    }
    MediaFileTransferControlFfi().use { control ->
      assertNull(recipient.kit.attachmentLocalAssets(recipient.key, group, listOf(target)).single().reference)
      assertNull(recipient.kit.openAttachmentHandoff(recipient.key, group, target, control))
      if (fixture) {
        assertEquals(before, fixtureCall("stats"))
        fixtureCall("pause", "POST")
        try {
          val reference = checkNotNull(recipient.kit.requestExplicitAttachment(recipient.key, group, target))
          await("HTTP starts after the explicit request") { fixtureCall("stats") > before }
          assertTrue(recipient.kit.controlAttachment(recipient.key, reference, AttachmentControlFfi.CANCEL))
          await("native attachment cancellation") {
            recipient.kit.attachmentTransferSnapshot(recipient.key, group, listOf(target)).items.single().state == AttachmentTransferStateFfi.CANCELLED
          }
          assertTrue(recipient.kit.controlAttachment(recipient.key, reference, AttachmentControlFfi.RETRY))
        } finally { fixtureCall("resume", "POST") }
      } else assertNotNull(recipient.kit.requestExplicitAttachment(recipient.key, group, target))
      await("manual encrypted media download") {
        recipient.kit.attachmentTransferSnapshot(recipient.key, group, listOf(target)).items.single().state == AttachmentTransferStateFfi.READY
      }
      val retained = recipient.kit.attachmentLocalAssets(recipient.key, group, listOf(target)).single()
      assertNotNull(retained.reference)
      assertEquals(payload.size.toULong(), retained.byteCount)
      val opened = checkNotNull(recipient.kit.openAttachmentHandoff(recipient.key, group, target, control))
      try {
        assertArrayEquals(payload, File(opened.path).readBytes())
        assertEquals(opened.verification.fileName, File(opened.path).name)
        val local = recipient.kit.attachmentLocalAssets(recipient.key, group, listOf(target)).single()
        assertEquals(opened.verification, local.verification)
        assertEquals(payload.size.toULong(), local.byteCount)
      }
      finally { recipient.kit.releaseAttachmentHandoff(opened.lease) }
    }
    val afterDownload = if (fixture) fixtureCall("stats") else 0
    recipient.close()
    recipient.start()
    MediaFileTransferControlFfi().use { control ->
      val reopened = checkNotNull(recipient.kit.openAttachmentHandoff(recipient.key, group, target, control))
      try { assertArrayEquals(payload, File(reopened.path).readBytes()) }
      finally { recipient.kit.releaseAttachmentHandoff(reopened.lease) }
    }
    if (fixture) assertEquals(afterDownload, fixtureCall("stats"))
    // Four native slots reserve up to two 900 MiB copies each. Devices
    // below the reserve exercise the serial path above.
    val previousMediaAt = if (fixture && android.os.StatFs(recipient.directory.path).availableBytes > 8_000_000_000L) {
      val parallelCaption = "Parallel download fixture"
      val paths = (0..1).map { index ->
        File(sender.directory, "parallel-$index.txt").apply { writeText("Parallel fixture ${UUID.randomUUID()}") }
      }
      val parallelRequest = MediaFileUploadRequestFfi(
        paths.map { file ->
          MediaFileUploadAttachmentRequestFfi(file.canonicalPath, file.length().toULong(), file.name, "text/plain", null, null)
        },
        parallelCaption, true, blossom, emptyList(),
      )
      MediaFileTransferControlFfi().use {
        assertNotNull(sender.kit.uploadMediaFilesWithClientToken(sender.key, group, parallelRequest, it, "fixture-parallel").acceptance)
      }
      recipient.receives(group, sender.key, parallelCaption)
      val parallelRow = recipient.kit.timelineMessages(recipient.key, TimelineMessageQueryFfi(group, parallelCaption, null, null, null,
        cursorGroupId = null, before = null, beforeMessageId = null, after = null, afterMessageId = null, limit = 30u)).messages.single()
      val targets = paths.indices.map { index ->
        AttachmentLocalTargetFfi(parallelRow.messageIdHex, checkNotNull(parallelRow.sourceMessageIdHex), index.toUInt())
      }
      val parallelStart = fixtureCall("stats")
      fixtureCall("pause", "POST")
      try {
        for (target in targets) {
          assertNotNull(recipient.kit.requestExplicitAttachment(recipient.key, group, target))
        }
        await("both explicit Blossom HTTP requests start before either response finishes") {
          fixtureCall("stats") == parallelStart + targets.size
        }
      } finally {
        fixtureCall("resume", "POST")
      }
      await("parallel attachments are both verified and retained") {
        recipient.kit.attachmentTransferSnapshot(recipient.key, group, targets).items.all { it.state == AttachmentTransferStateFfi.READY }
      }
      parallelRow.timelineAt
    } else row.timelineAt
    val voice = File(sender.directory, "fixture-voice.m4a").apply { writeBytes("voice fixture".toByteArray()) }
    val video = File(sender.directory, "arbitrary-filename.mp4").apply { writeBytes("round fixture".toByteArray()) }
    val voiceSize = voice.length().toULong()
    val videoSize = video.length().toULong()
    val voiceStage = File(sender.directory, "fixture-voice.stage")
    val videoStage = File(sender.directory, "fixture-video.stage")
    val voiceKey = "31".repeat(32)
    val videoKey = "32".repeat(32)
    val duration = 3.5
    val waveform = listOf(0.0, 15.0 / 31, 1.0)
    assertEquals(voiceSize, sender.stageOutgoingFile(voice.canonicalPath, voiceStage.canonicalPath, voiceKey))
    assertEquals(videoSize, sender.stageOutgoingFile(video.canonicalPath, videoStage.canonicalPath, videoKey))
    assertTrue(voice.delete())
    assertTrue(video.delete())
    sender.close()
    sender.start()
    val queuedToken = "fixture-queued-media"
    val recordingInputs = listOf(
      MediaFileUploadAttachmentRequestFfi(
        sourcePath = voiceStage.canonicalPath,
        expectedSize = voiceSize,
        fileName = voice.name,
        mediaType = "audio/mp4",
        dim = null,
        thumbhash = null,
      ),
      MediaFileUploadAttachmentRequestFfi(
        sourcePath = videoStage.canonicalPath,
        expectedSize = videoSize,
        fileName = video.name,
        mediaType = "video/mp4",
        dim = "720x720",
        thumbhash = null,
      ),
    )
    val recordingTags = listOf(
      mediaMetadata(0, voiceSize, duration, waveform, "voice"),
      mediaMetadata(1, videoSize, 5.0, emptyList(), "round"),
    )
    // History is sorted by whole timeline seconds, with an opaque ID tie-break.
    // Both the head and the exact-second query below must address this batch.
    waitForNextTimelineSecond(previousMediaAt)
    val keys = mapOf(voiceStage.canonicalPath to voiceKey, videoStage.canonicalPath to videoKey)
    val receipt = MediaFileTransferControlFfi.sealedUpload(keys, listOf(blossom), false).use { control ->
      val recording = MediaFileUploadRequestFfi(recordingInputs, "Queued upload", true, null,
        recordingTags + listOf(listOf("e", row.messageIdHex, "", "reply")))
      sender.kit.uploadMediaFilesWithClientToken(sender.key, group, recording, control, queuedToken)
    }
    val accepted = checkNotNull(receipt.acceptance)
    assertNotNull(sender.kit.localSendStatus(sender.key, group, queuedToken))
    assertTrue(voiceStage.delete())
    assertTrue(videoStage.delete())
    val selectedDraft = sender.kit.selectedMessageDraft(sender.key, group)
    try { assertTrue(selectedDraft.draft?.mediaAttachments.orEmpty().isEmpty()) }
    finally { selectedDraft.destroy() }
    recipient.receives(group, sender.key, "Queued upload")
    val delivered = recipient.kit.messages(recipient.key, group, 25u, null).filter { it.plaintext == "Queued upload" }
    assertEquals(listOf(accepted.messageIdHex), delivered.map { it.messageIdHex })
    recipient.close()
    recipient.start()
    val persisted = recipient.kit.timelineMessages(recipient.key,
      latestTimeline(group, "Queued upload")).messages.single()
    assertTrue(persisted.timelineAt > previousMediaAt)
    assertEquals(listOf(
      listOf("boop-media", "0", "13", "3.5", "0,15,31", "voice"),
      listOf("boop-media", "1", "13", "5.0", "", "round"),
    ), persisted.tags.filter { it.values.first() == "boop-media" }.map { it.values })
    assertEquals(row.messageIdHex, persisted.replyToMessageIdHex)
    assertEquals("arbitrary-filename.mp4", (persisted.media[1] as MediaAttachmentOutcomeFfi.Accepted).reference.fileName)
    val historyGets = if (fixture) fixtureCall("stats") else 0
    recipient.kit.attachmentHistoryPage(recipient.key, group, 1u, null).use { initial ->
      val first = (initial as AttachmentPageReadFfi.Page).page
      recipient.kit.attachmentHistoryPage(recipient.key, group, 1u, checkNotNull(first.nextCursor)).use { following ->
        val second = (following as AttachmentPageReadFfi.Page).page
        val entries = listOf(first.entries.single(), second.entries.single())
        assertEquals(listOf(persisted.messageIdHex, persisted.messageIdHex), entries.map { it.messageIdHex })
        assertEquals(listOf(AttachmentCategoryFfi.AUDIO, AttachmentCategoryFfi.VIDEO), entries.map { it.category })
        assertEquals(listOf(0u, 1u), entries.map { (it.attachment as MediaAttachmentOutcomeFfi.Accepted).attachmentIndex })
        assertTrue(entries.all { it.messageIdHex == persisted.messageIdHex && it.sourceMessageIdHex == persisted.sourceMessageIdHex })
      }
    }
    val history = SharedMediaHistory()
    val conversation = SharedMediaHistory.Query(group, null, null, null, null)
    val account = SharedMediaHistory.Query(group, sender.key, persisted.timelineAt, persisted.timelineAt, null)
    suspend fun read(query: SharedMediaHistory.Query, cursor: String? = null, baseline: String? = null) =
      history.page(recipient.kit, recipient.key, query, cursor, baseline, 1u)
    try {
      val groupHead = read(conversation)
      val secondGroupHead = read(conversation)
      val groupBase = checkNotNull(groupHead["baseline"] as? String)
      val secondGroupBase = checkNotNull(secondGroupHead["baseline"] as? String)
      val groupNext = checkNotNull(groupHead["next"] as? String)
      assertNotEquals(groupBase, secondGroupBase)
      assertEquals("unchanged", history.changes(recipient.kit, recipient.key, groupBase))
      assertEquals(true, read(conversation, groupNext, secondGroupBase)["restart"])
      val groupTail = read(conversation, groupNext, groupBase)
      assertEquals(groupBase, groupTail["baseline"])
      val groupItems = (listOf(groupHead, groupTail).flatMap { it["rows"] as List<*> }).filterIsInstance<Map<*, *>>()
      assertEquals(listOf(0.0, 1.0), groupItems.map { (it["item"] as Map<*, *>)["index"] })
      assertTrue(groupItems.all { it["group"] == group && it["source"] == persisted.sourceMessageIdHex && it["sender"] == sender.key })

      val accountItems = mutableListOf<Map<*, *>>()
      var page = read(account)
      val accountBase = checkNotNull(page["baseline"] as? String)
      for (step in 0 until 32) {
        accountItems += (page["rows"] as List<*>).filterIsInstance<Map<*, *>>()
        val next = page["next"] as? String ?: break
        page = read(account, next, accountBase)
      }
      assertEquals(listOf(0.0, 1.0), accountItems.map { (it["item"] as Map<*, *>)["index"] })
      assertTrue(accountItems.all { it["group"] == group && it["sender"] == sender.key })
      assertEquals("unchanged", history.changes(recipient.kit, recipient.key, accountBase))
      history.release(groupBase)
      assertEquals("restart", history.changes(recipient.kit, recipient.key, groupBase))
      assertEquals("unchanged", history.changes(recipient.kit, recipient.key, secondGroupBase))
    } finally {
      history.close()
    }
    if (fixture) assertEquals(historyGets, fixtureCall("stats"))
    val anchored = ConversationWindow(recipient.kit.openConversationWindow(
      recipient.key, group, ConversationOpenModeFfi.MESSAGE, accepted.messageIdHex, 3u, 15_000u,
    ))
    try {
      val messages = checkNotNull(anchored.initial())["messages"] as List<*>
      val message = messages.filterIsInstance<Map<*, *>>().single { it["id"] == accepted.messageIdHex }
      val attachments = (message["attachments"] as List<*>).filterIsInstance<Map<*, *>>()
      assertEquals(listOf("accepted", "accepted"), attachments.map { it["outcome"] })
      assertEquals(listOf(0.0, 1.0), attachments.map { it["index"] })
      assertEquals(listOf("13", "3.5", "0,15,31", "voice"), attachments[0]["metadata"])
      assertEquals(listOf("13", "5.0", "", "round"), attachments[1]["metadata"])
      val content = checkNotNull(message["content"] as? Map<*, *>)
      assertEquals(
        listOf(mapOf("kind" to "paragraph", "children" to listOf(mapOf("kind" to "text", "text" to "Queued upload")))),
        content["blocks"],
      )
      assertEquals(row.messageIdHex, (message["replyPreview"] as? Map<*, *>)?.get("id"))
      assertEquals(false, message["recipientConfirmed"])
      assertNotNull(persisted.sourceMessageIdHex)
      assertEquals(persisted.sourceMessageIdHex, message["sourceId"])
    } finally { anchored.stop() }
  }

  private suspend fun waitForNextTimelineSecond(timelineAt: ULong) {
    val nextSecond = (timelineAt.toLong() + 1) * 1_000
    delay((nextSecond - System.currentTimeMillis()).coerceAtLeast(0))
  }

  private fun latestTimeline(group: String, search: String? = null) =
    TimelineMessageQueryFfi(group, search, null, null, null,
      cursorGroupId = null, before = null, beforeMessageId = null, after = null, afterMessageId = null, limit = 1u)

  private class Client(val directory: File, private val relay: String) {
    // PQ Welcomes can cross the inline limit even in a two-person chat.
    private val blossom = InstrumentationRegistry.getArguments().getString("blossom")
    suspend fun stageOutgoingFile(source: String, target: String, secret: String) =
      MediaFileTransferControlFfi().use { control -> kit.stageOutgoingFile(key, source, target, secret, control) }
    private val store = MemorySecretStore()
    private var running: Marmot? = null
    val kit: Marmot get() = checkNotNull(running)
    lateinit var key: String
      private set

    suspend fun start(
      identity: String? = null,
      messaging: Boolean = true,
      beforeStart: ((Marmot) -> Unit)? = null,
    ) {
      val opened = Marmot.newWithConfiguration(
        rootPath = directory.canonicalPath,
        relayUrls = listOf(relay),
        options = MarmotOptions(
          relayPolicy = if (blossom?.startsWith("http://127.0.0.1:") == true)
            RelayPolicyFfi.ALLOW_LOOPBACK_RELAYS_AND_BLOBS else RelayPolicyFfi.ALLOW_LOOPBACK,
          secretStore = store,
          deployment = marmotDeploymentNeutral().copy(
            newGroupMediaEndpoints = listOfNotNull(blossom),
            groupImageEndpoint = blossom,
          ),
          attachmentAcquisitionMode = AttachmentAcquisitionModeFfi.HOST_MANAGED,
          parallelExplicitDownloads = true,
        ),
      )
      running = opened
      beforeStart?.invoke(opened)
      if (messaging) opened.start()
      if (!::key.isInitialized) {
        val relays = listOf(relay)
        key = when {
          identity == null -> opened.createIdentityWithProfile(relays, relays, relays, true).account.accountIdHex
          else -> opened.login(identity, relays, relays, relays, true).accountIdHex
        }
      } else {
        assertEquals(key, opened.listAccounts().single().accountIdHex)
      }
    }

    suspend fun close() {
      val opened = running ?: return
      running = null
      try { opened.shutdownAndClose() } finally { opened.close() }
    }

    suspend fun accept(group: String) {
      await("Welcome for ${directory.name}") { kit.chatList(key, false).any { it.groupIdHex == group && it.pendingConfirmation } }
      kit.acceptGroupInvite(key, group)
    }

    suspend fun receives(group: String, sender: String, text: String) {
      await("decryption on ${directory.name} for fixture message '$text'") {
        kit.messages(key, group, 40u, null).any { it.sender == sender && it.plaintext == text }
      }
    }

    suspend fun receivesApplicationEvent(
      group: String, sender: String, kind: ULong, body: String, messageId: String, replyTo: String? = null,
    ) {
      val query = TimelineMessageQueryFfi(group, null, null, null, null, cursorGroupId = null,
        before = null, beforeMessageId = null, after = null, afterMessageId = null, limit = 40u)
      await("application event kind $kind on ${directory.name}") {
        val received = kit.timelineMessages(key, query).messages.singleOrNull {
          it.sender == sender && it.kind == kind && it.plaintext == body
        }
        if (received == null) false else {
          assertEquals(messageId, received.messageIdHex)
          if (replyTo != null) assertEquals(
            listOf(listOf("e", replyTo, "", "reply")),
            received.tags.filter { it.values.firstOrNull() == "e" }.map { it.values },
          )
          true
        }
      }
      val window = ConversationWindow(kit.openConversationWindow(
        key, group, ConversationOpenModeFfi.LATEST, null, 40u, 15_000u,
      ))
      try {
        val projected = (window.initial()?.get("messages") as List<*>).filterIsInstance<Map<*, *>>()
          .single { it["id"] == messageId }
        assertEquals(body, projected["text"])
        assertEquals(replyTo, projected["replyTo"])
      } finally { window.stop() }
    }
  }

  private class MemorySecretStore : SecretStore {
    private val keys = mutableMapOf<String, Pair<String, String>>()

    @Synchronized override fun hasSecretForLabel(label: String) = keys.values.any { it.first == label }
    @Synchronized override fun hasSecretForAccountId(accountIdHex: String) = keys.containsKey(accountIdHex)
    @Synchronized override fun writeSecret(label: String, accountIdHex: String, secretKeyHex: String) { keys[accountIdHex] = label to secretKeyHex }
    @Synchronized override fun loadSecret(label: String, accountIdHex: String): String =
      keys[accountIdHex]?.takeIf { it.first == label }?.second
        ?: throw MarmotKitException.SecretNotFound("Fixture credential missing")
    @Synchronized override fun removeSecret(label: String, accountIdHex: String) { keys.remove(accountIdHex) }
  }

  companion object {
    private suspend fun await(stage: String, predicate: suspend () -> Boolean) {
      try {
        withTimeout(35_000) {
          while (!predicate()) delay(100)
        }
      } catch (timeout: kotlinx.coroutines.TimeoutCancellationException) {
        throw AssertionError("Timed out at $stage", timeout)
      }
    }
  }
}
