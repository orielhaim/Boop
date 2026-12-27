import type { SocialDocument } from "./wire";

export const postPreviewLength = 320;
export const lineBreakCost = 32;

// Public attachments are also written as literal URLs for other clients.
// Strip those duplicates before charging the preview's line and text budget.
// Keep authored captions, links and the original signed document intact.
export function postDisplayNodes(
  nodes: SocialDocument["nodes"],
  attachments: readonly { url: string }[],
) {
  if (!attachments.length) return nodes;
  const gallery = new Set(attachments.map(({ url }) => url));
  const result: SocialDocument["nodes"] = [];
  let afterMedia = false;
  for (const node of nodes) {
    if (
      node.kind === "link" &&
      gallery.has(node.url) &&
      (node.label === node.url || socialWebURL(node.label)?.href === node.url)
    ) {
      afterMedia = true;
      continue;
    }
    if (afterMedia) {
      if (node.kind === "soft_break" || node.kind === "hard_break") continue;
      if (node.kind === "text") {
        const previous = result.at(-1);
        const trim =
          !previous ||
          previous.kind === "hard_break" ||
          previous.kind === "soft_break" ||
          (previous.kind === "text" && /\s$/u.test(previous.text));
        const text = trim ? node.text.trimStart() : node.text;
        if (!text) continue;
        result.push(text === node.text ? node : { ...node, text });
        afterMedia = false;
        continue;
      }
    }
    afterMedia = false;
    result.push(node);
  }
  if (afterMedia) {
    while (result.length) {
      const last = result.pop();
      if (!last || last.kind === "soft_break" || last.kind === "hard_break")
        continue;
      if (last.kind !== "text") result.push(last);
      else if (last.text.trimEnd())
        result.push({ ...last, text: last.text.trimEnd() });
      else continue;
      break;
    }
  }
  return result;
}

// A single Markdown destination can cover several independently styled spans.
// Stop at its closing mark so adjacent text cannot affect the assessment.
export function markedLinkLabel(nodes: SocialDocument["nodes"], start: number) {
  let label = "";
  let depth = 1;
  for (
    let i = start + 1;
    i < nodes.length && i <= start + 256 && label.length <= 8192;
    i++
  ) {
    const node = nodes[i];
    if (node.kind === "start") depth++;
    else if (node.kind === "end") {
      if (!--depth) break;
    } else if (node.kind === "text" || node.kind === "code") label += node.text;
    else if (node.kind === "soft_break" || node.kind === "hard_break")
      label += " ";
  }
  return label.slice(0, 8193);
}

// Count Unicode code points against one budget across both plain and rich spans.
// The cut index stays in UTF-16 units for String.slice.
export function postPreview(text: string, budget = postPreviewLength) {
  if (budget === Infinity) return { text, remaining: budget, truncated: false };
  if (text.length <= budget && !/[\n\uD800-\uDBFF]/.test(text))
    return { text, remaining: budget - text.length, truncated: false };
  let end = 0;
  for (const character of text) {
    budget -= character === "\n" ? lineBreakCost : 1;
    if (budget < 0) break;
    end += character.length;
  }
  if (end === text.length) return { text, remaining: budget, truncated: false };
  let preview = text.slice(0, end).trimEnd();
  if (end > 0 && !/\s/u.test(text.charAt(end))) {
    const lastSpace = preview.search(/\s+\S*$/u);
    if (lastSpace > 0 && preview.length - lastSpace <= 24)
      preview = preview.slice(0, lastSpace);
  }
  return { text: preview, remaining: budget, truncated: true };
}

export function socialWebURL(value: string) {
  try {
    const url = new URL(value);
    if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.host &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    /* Unsupported links stay as text. */
  }
}

// Only shorten a literal URL. Retain authored labels, the actual host (including
// ports and punycode) and the original URL for activation and screen readers.
export function previewLink(label: string, target: string) {
  if (!/^https?:\/\//iu.test(label)) return label;
  const url = socialWebURL(target);
  if (!url || (target !== label && socialWebURL(label)?.href !== url.href))
    return label;
  const origin = (url.protocol === "http:" ? "http://" : "") + url.host;
  const path = url.pathname === "/" ? "" : url.pathname;
  const limit = Math.max(0, 42 - origin.length);
  const shortened = path.slice(0, limit).replace(/%[\da-f]?$/iu, "");
  return (
    origin +
    shortened +
    (path.length > shortened.length || url.search || url.hash ? "…" : "")
  );
}
