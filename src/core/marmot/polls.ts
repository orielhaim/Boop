import { utf8ToBytes } from "@noble/hashes/utils.js";

const forbidden = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
function validText(value: string, max: number) {
  return (
    Boolean(value) && !forbidden.test(value) && utf8ToBytes(value).length <= max
  );
}

export function pollDraft(
  question: string,
  options: readonly string[],
  hours: string,
) {
  const title = question.trim();
  const labels = options.map((label) => label.trim()).filter(Boolean);
  const duration = Number(hours);
  const error =
    hours && (!/^\d{1,3}$/.test(hours) || duration < 1 || duration > 720)
      ? "pollDurationError"
      : title && !validText(title, 1024)
        ? "pollQuestionError"
        : labels.some((label) => !validText(label, 256))
          ? "pollLabelError"
          : labels.length > 10 || new Set(labels).size !== labels.length
            ? "pollChoicesError"
            : undefined;
  const ready = Boolean(title && labels.length >= 2 && !error);
  return { title, labels, duration, error, ready } as const;
}

export function nextSelection(
  current: readonly string[],
  id: string,
  multiple: boolean,
) {
  if (current.includes(id)) return current.filter((item) => item !== id);
  return multiple ? [...current, id] : [id];
}

/** A single choice divides the electorate. Allocate the remaining percentage
 * points to the largest remainders so a tie or a third never creates 101%. */
export function pollPercentages(
  options: readonly { votes: number }[],
  participants: number,
  multiple: boolean,
) {
  if (participants <= 0) return options.map(() => 0);
  const shares = options.map(({ votes }) =>
    Math.min(100, (100 * votes) / participants),
  );
  if (
    multiple ||
    options.reduce((sum, option) => sum + option.votes, 0) !== participants
  )
    return shares.map(Math.round);
  const rounded = shares.map(Math.floor);
  const remaining = 100 - rounded.reduce((sum, percent) => sum + percent, 0);
  const order = shares
    .map((n, index) => ({ index, fraction: n - Math.floor(n) }))
    .sort((a, b) => b.fraction - a.fraction);
  for (const { index } of order.slice(0, remaining))
    rounded[index] = (rounded[index] ?? 0) + 1;
  return rounded;
}
