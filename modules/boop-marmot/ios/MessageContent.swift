func messageContent(_ doc: MarkdownDocumentFfi) -> Document {
  ["blocks": doc.blocks.map(block), "truncated": doc.truncated]
}

private func block(_ value: MarkdownBlockFfi) -> Document {
  switch value {
  case .paragraph(let inlines): return node("paragraph", children: inlines.map(inline))
  case .heading(let level, let inlines):
    return adding(node("heading", children: inlines.map(inline)), "level", Int(level))
  case .thematicBreak: return node("break")
  case .codeBlock(_, _, let content): return node("code", content)
  case .mathBlock(let content): return node("math", content)
  case .blockQuote(let blocks, _): return node("quote", children: blocks.map(block))
  case .listBlock(let kind, _, let items):
    return node("list", children: items.enumerated().map { index, item in
      let marker: String
      switch kind {
      case .bullet: marker = "•"
      case .ordered(let start, let delimiter): marker = "\(UInt64(start) + UInt64(index))\(delimiter)"
      }
      let suffix = item.checked.map { $0 ? " ☑" : " ☐" } ?? ""
      return node("listItem", marker + suffix, children: item.blocks.map(block))
    })
  case .table(_, let header, let rows):
    return node("table", children: ([header] + rows).map { row in
      node("tableRow", children: row.map { node("tableCell", children: $0.inlines.map(inline)) })
    })
  case .details(let summary, _, let body, _):
    return node("details", children: [node("paragraph", children: summary.map(inline))] + body.map(block))
  }
}

private func inline(_ value: MarkdownInlineFfi) -> Document {
  switch value {
  case .text(let content): return node("text", content)
  case .softBreak, .hardBreak: return node("text", "\n")
  case .code(let content): return node("code", content)
  case .math(let content): return node("math", content)
  case .emph(let children): return node("italic", children: children.map(inline))
  case .strong(let children): return node("bold", children: children.map(inline))
  case .strikethrough(let children): return node("strike", children: children.map(inline))
  case .link(let dest, _, let children, let classification, let verdict):
    return link(verdict, children.map(inline), dest, classification != .sensitive)
  case .image(_, _, let alt, _): return node("paragraph", children: alt.map(inline))
  case .autolink(let url, _, let classification, let verdict):
    return link(verdict, [node("text", url)], url, classification != .sensitive)
  case .nostrMention(let entity), .nostrUri(let entity):
    return adding(node("nostr", entity.bech32), "target", bridgeValue(referenceDocument(entity.bech32, .prose)))
  case .timestamp(let unixSeconds, let style):
    return adding(node("timestamp", String(unixSeconds)), "style", wireName(style))
  }
}

func referenceDocument(_ reference: String, _ mode: ReferenceContextFfi) -> Document? {
  guard let decoded = try? decodeReference(reference: reference, context: mode) else { return nil }
  switch decoded.target {
  case .identity(let publicKeyHex):
    if mode == .identity { return ["key": publicKeyHex, "relays": decoded.relayHints] }
    return ["kind": "identity", "key": publicKeyHex]
  case .event(let eventIdHex): return ["kind": "event", "id": eventIdHex]
  case .coordinate(let kind, let authorHex, let d):
    return ["kind": "coordinate", "coordinate": "\(kind):\(authorHex):\(d)"]
  }
}

private func link(_ verdict: MarkdownLinkVerdictFfi, _ children: [Document], _ raw: String, _ pluginVisible: Bool) -> Document {
  let result: Document
  switch verdict {
  case .inert:
    result = ["kind": "inert"]
  case .inApp(let url):
    result = ["kind": "inApp", "url": url, "target": bridgeValue(referenceDocument(url, .prose))]
  case .external(let url, let displayHost, let confirmationReasons):
    var external: Document = [
      "kind": "external",
      "url": url,
      "confirmationReasons": confirmationReasons.map { wireName($0) },
    ]
    if let displayHost { external["displayHost"] = ["ascii": displayHost.ascii, "unicode": displayHost.unicode] }
    result = external
  }
  var label = node("link", children: children)
  if pluginVisible && raw.utf8.count <= 4_096 { label["pluginDestination"] = raw }
  return adding(label, "linkVerdict", result)
}

private func node(_ kind: String, _ text: String? = nil, children: [Document]? = nil) -> Document {
  var result: Document = ["kind": kind]
  if let text { result["text"] = text }
  if let children { result["children"] = children }
  return result
}

private func adding(_ document: Document, _ field: String, _ value: Any) -> Document {
  var result = document
  result[field] = value
  return result
}
