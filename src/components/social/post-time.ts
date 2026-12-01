const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MAX_DATE_SECONDS = 8.64e12;

type RelativeUnit = "minute" | "hour" | "day";

function relativeInterval(age: number) {
  return age < HOUR ? MINUTE : age < DAY ? HOUR : DAY;
}

export function relativePostTime(seconds: number, now: number) {
  if (!Number.isFinite(seconds) || Math.abs(seconds) > MAX_DATE_SECONDS)
    return null;
  const age = Math.max(0, now / 1000 - seconds);
  if (age >= WEEK || !Number.isFinite(age)) return null;
  const interval = relativeInterval(age);
  const unit: RelativeUnit =
    interval === MINUTE ? "minute" : interval === HOUR ? "hour" : "day";
  return { unit, count: Math.floor(age / interval) };
}

function nextLabelChange(seconds: number, now: number) {
  if (!Number.isFinite(seconds) || Math.abs(seconds) > MAX_DATE_SECONDS)
    return Infinity;
  const age = Math.max(0, now / 1000 - seconds);
  if (age >= WEEK || !Number.isFinite(age)) return Infinity;
  const interval = relativeInterval(age);
  return (seconds + (Math.floor(age / interval) + 1) * interval) * 1000;
}

const deadlines = new Map<() => void, { seconds: number; at: number }>();
let timer: ReturnType<typeof setTimeout> | undefined;
let scheduledAt = Infinity;

function schedule() {
  let next = Infinity;
  for (const { at } of deadlines.values()) next = Math.min(next, at);
  if (next === scheduledAt) return;
  clearTimeout(timer);
  scheduledAt = next;
  if (next === Infinity) return;
  timer = setTimeout(refresh, Math.min(2_147_483_647, next - Date.now()));
}

function refresh() {
  const now = Date.now();
  scheduledAt = Infinity;
  for (const [listener, deadline] of deadlines) {
    if (deadline.at > now) continue;
    deadline.at = nextLabelChange(deadline.seconds, now);
    listener();
  }
  schedule();
}

export function subscribePostTime(seconds: number, listener: () => void) {
  const at = nextLabelChange(seconds, Date.now());
  if (at === Infinity) return () => {};
  const deadline = { seconds, at };
  deadlines.set(listener, deadline);
  if (at < scheduledAt) schedule();
  return () => {
    deadlines.delete(listener);
    if (deadline.at === scheduledAt || !deadlines.size) schedule();
  };
}

const formats = new Map<
  string | undefined,
  {
    date: Intl.DateTimeFormat;
    dateTime: Intl.DateTimeFormat;
  }
>();

export function formatPostDate(
  seconds: number,
  locale: string | undefined,
  includeTime = false,
) {
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) return "";
  let available = formats.get(locale);
  if (!available) {
    available = {
      date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }),
      dateTime: new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    };
    formats.set(locale, available);
  }
  return (includeTime ? available.dateTime : available.date).format(date);
}
