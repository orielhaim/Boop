export const postPreviewLength = 320;
export const lineBreakCost = 32;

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
