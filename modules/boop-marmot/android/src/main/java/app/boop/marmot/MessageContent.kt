package app.boop.marmot

import dev.ipf.marmotkit.*

internal fun referenceDocument(reference: String, mode: ReferenceContextFfi): Document? =
  try {
    val decoded = decodeReference(reference, mode)
    when (val target = decoded.target) {
      is ReferenceTargetFfi.Identity -> if (mode == ReferenceContextFfi.IDENTITY)
        mapOf("key" to target.publicKeyHex, "relays" to decoded.relayHints)
      else mapOf("kind" to "identity", "key" to target.publicKeyHex)
      is ReferenceTargetFfi.Event -> mapOf("kind" to "event", "id" to target.eventIdHex)
      is ReferenceTargetFfi.Coordinate -> mapOf(
        "kind" to "coordinate", "coordinate" to "${target.kind}:${target.authorHex}:${target.d}"
      )
    }
  } catch (_: ReferenceDecodeErrorFfi) {
    null
  }

private fun mention(entity: String) = node("nostr", entity) +
  ("target" to referenceDocument(entity, ReferenceContextFfi.PROSE))

internal fun MarkdownDocumentFfi.document(): Document = mapOf(
  "blocks" to blocks.map { it.document() },
  "truncated" to truncated,
)

private fun MarkdownBlockFfi.document(): Document = when (this) {
  is MarkdownBlockFfi.Paragraph -> node("paragraph", children = inlines.map { it.document() })
  is MarkdownBlockFfi.Heading -> node("heading", children = inlines.map { it.document() }) + ("level" to level.toInt())
  MarkdownBlockFfi.ThematicBreak -> node("break")
  is MarkdownBlockFfi.CodeBlock -> node("code", content)
  is MarkdownBlockFfi.MathBlock -> node("math", content)
  is MarkdownBlockFfi.BlockQuote -> node("quote", children = blocks.map { it.document() })
  is MarkdownBlockFfi.ListBlock -> node("list", children = items.mapIndexed { index, item ->
    val marker = when (val style = kind) {
      is MarkdownListKindFfi.Bullet -> "•"
      is MarkdownListKindFfi.Ordered -> "${style.start.toLong() + index}${style.delimiter}"
    }
    node("listItem", item.checked?.let { if (it) "$marker ☑" else "$marker ☐" } ?: marker,
      item.blocks.map { it.document() })
  })
  is MarkdownBlockFfi.Table -> node("table", children = (listOf(header) + rows).map { row ->
    node("tableRow", children = row.map { node("tableCell", children = it.inlines.map { inline -> inline.document() }) })
  })
  is MarkdownBlockFfi.Details -> node("details", children = listOf(node("paragraph", children = summary.map { it.document() })) +
    body.map { it.document() })
}

private fun MarkdownInlineFfi.document(): Document = when (this) {
  is MarkdownInlineFfi.Text -> node("text", content)
  MarkdownInlineFfi.SoftBreak, MarkdownInlineFfi.HardBreak -> node("text", "\n")
  is MarkdownInlineFfi.Code -> node("code", content)
  is MarkdownInlineFfi.Math -> node("math", content)
  is MarkdownInlineFfi.Emph -> node("italic", children = children.map { it.document() })
  is MarkdownInlineFfi.Strong -> node("bold", children = children.map { it.document() })
  is MarkdownInlineFfi.Strikethrough -> node("strike", children = children.map { it.document() })
  is MarkdownInlineFfi.Link -> link(verdict, children.map { it.document() }, dest,
    classification != MarkdownLinkDestinationKindFfi.SENSITIVE)
  is MarkdownInlineFfi.Image -> node("paragraph", children = alt.map { it.document() })
  is MarkdownInlineFfi.Autolink -> link(verdict, listOf(node("text", url)), url,
    classification != MarkdownLinkDestinationKindFfi.SENSITIVE)
  is MarkdownInlineFfi.NostrMention -> mention(entity.bech32)
  is MarkdownInlineFfi.NostrUri -> mention(entity.bech32)
  is MarkdownInlineFfi.Timestamp -> node("timestamp", unixSeconds.toString()) + ("style" to style.name.lowercase())
}

private fun link(verdict: MarkdownLinkVerdictFfi, children: List<Document>, raw: String, pluginVisible: Boolean): Document =
  (node("link", children = children) + if (pluginVisible && raw.length <= 4096) mapOf("pluginDestination" to raw) else emptyMap()) + ("linkVerdict" to when (verdict) {
    MarkdownLinkVerdictFfi.Inert -> mapOf("kind" to "inert")
    is MarkdownLinkVerdictFfi.InApp -> mapOf("kind" to "inApp", "url" to verdict.url, "target" to referenceDocument(verdict.url, ReferenceContextFfi.PROSE))
    is MarkdownLinkVerdictFfi.External -> mapOf(
      "kind" to "external",
      "url" to verdict.url,
      "displayHost" to verdict.displayHost?.let { mapOf("ascii" to it.ascii, "unicode" to it.unicode) },
      "confirmationReasons" to verdict.confirmationReasons.map { it.name.lowercase() },
    )
  })

private fun node(kind: String, text: String? = null, children: List<Document>? = null): Document = when {
  children == null && text == null -> mapOf("kind" to kind)
  children == null -> mapOf("kind" to kind, "text" to text)
  text == null -> mapOf("kind" to kind, "children" to children)
  else -> mapOf("kind" to kind, "text" to text, "children" to children)
}
