import { createStore } from "zustand/vanilla";
import type { MarmotSearchResult } from "./native";
import { contactIdentity } from "./contact-share";

export type SearchCursor = { at: number; id: string };
type SearchPage = { rows: MarmotSearchResult[]; next: SearchCursor | null };
type Results = {
  rows: readonly MarmotSearchResult[];
  next?: SearchCursor | null;
  status: "pending" | "loading" | "ready" | "failed";
};

// Local nicknames are never indexed in MDK. Merge a page of public references
// with ordinary text hits, stopping at the first incomplete page's boundary.
// This keeps the MDK (timestamp, message id) cursor stable across equal times.
export function mergeContactResults(
  text: SearchPage,
  contacts: SearchPage,
  matches: (key: string) => boolean,
): SearchPage {
  const newer = (a: SearchCursor, b: SearchCursor) =>
    b.at - a.at || (a.id === b.id ? 0 : a.id > b.id ? -1 : 1);
  const next =
    text.next && contacts.next
      ? newer(text.next, contacts.next) <= 0
        ? text.next
        : contacts.next
      : (text.next ?? contacts.next);
  const rows = new Map(text.rows.map((row) => [row.id, row]));
  for (const row of contacts.rows) {
    const key = contactIdentity(row.text);
    if (key && matches(key)) rows.set(row.id, row);
  }
  const cursor = (row: MarmotSearchResult) => ({ at: row.sentAt, id: row.id });
  return {
    rows: [...rows.values()]
      .filter((row) => !next || newer(cursor(row), next) <= 0)
      .sort((a, b) => newer(cursor(a), cursor(b))),
    next,
  };
}

/** A search owns one ordered sequence of pages for one conversation and term. */
export function createConversationSearch(
  load: (before?: SearchCursor) => Promise<SearchPage>,
) {
  const initial: Results = { rows: [], status: "pending" };
  const results = createStore<Results>(() => initial);
  let generation = 0;

  async function next() {
    const state = results.getState();
    if (state.status === "loading" || state.next === null) return;
    const current = generation;
    results.setState({ status: "loading" });
    try {
      const page = await load(state.next);
      if (current !== generation) return;
      const unique = new Map(state.rows.map((row) => [row.id, row]));
      for (const row of page.rows) unique.set(row.id, row);
      const repeated =
        page.next &&
        page.next.id === state.next?.id &&
        page.next.at === state.next.at;
      results.setState({
        rows: [...unique.values()],
        next: repeated ? null : page.next,
        status: "ready",
      });
    } catch {
      if (current === generation) results.setState({ status: "failed" });
    }
  }

  return {
    subscribe: results.subscribe,
    snapshot: results.getState,
    next,
    reset() {
      generation++;
      results.setState(initial, true);
    },
  };
}

export function visibleSearchResult(
  row: MarmotSearchResult,
  now: number,
  hidden: ReadonlySet<string>,
  blocked: (sender: string) => boolean,
) {
  return (
    !hidden.has(row.id) &&
    !blocked(row.sender) &&
    (row.expiresAt == null || row.expiresAt * 1_000 > now)
  );
}
