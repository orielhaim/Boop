import { firstPreviewUrl } from "../messaging/link-previews";
import type { MarmotMessage } from "./native";

type VisibleMessage = Pick<
  MarmotMessage,
  | "id"
  | "sender"
  | "text"
  | "deleted"
  | "eventKind"
  | "attachments"
  | "expiresAt"
  | "invalidationStatus"
>;

// The active Chat Kit viewport is the authorization source for derived text
// and preview requests. The map is cleared when the screen loses eligibility.
export function createMarmotViewport(
  localKey: string,
  allowed: () => boolean,
  blocked: (key: string) => boolean,
) {
  let live: { group: string; rows: Map<string, VisibleMessage> } | undefined;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function message(id: string) {
    const item = allowed() ? live?.rows.get(id) : undefined;
    if (
      item &&
      !blocked(item.sender) &&
      !item.invalidationStatus &&
      (item.expiresAt == null || item.expiresAt * 1000 > Date.now())
    )
      return item;
  }
  return {
    open(group: string) {
      const owner = { group, rows: new Map<string, VisibleMessage>() };
      const previous = live;
      live = owner;
      if (previous?.rows.size) notify();
      return {
        update(rows: readonly VisibleMessage[]) {
          if (live !== owner) return;
          const next = new Map<string, VisibleMessage>();
          let changed = false;
          for (const row of rows) {
            if (
              row.deleted ||
              row.invalidationStatus ||
              (row.eventKind !== 9 && row.eventKind !== 1111)
            )
              continue;
            next.set(row.id, row);
            const before = owner.rows.get(row.id);
            if (
              !before ||
              before.sender !== row.sender ||
              before.text !== row.text ||
              before.expiresAt !== row.expiresAt ||
              before.attachments.length !== row.attachments.length
            )
              changed = true;
          }
          if (!changed && owner.rows.size === next.size) return;
          // Replace eligibility atomically. Reactions and delivery updates
          // must never momentarily revoke a still-visible preview or translation.
          owner.rows = next;
          notify();
        },
        close() {
          if (live !== owner) return;
          live = undefined;
          owner.rows.clear();
          notify();
        },
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    authorizePreview(target: { peer: string; id: string; url: string }) {
      const row = message(target.id);
      return (
        live?.group === target.peer &&
        Boolean(
          row &&
          row.attachments.length === 0 &&
          firstPreviewUrl(row.text) === target.url,
        )
      );
    },
    incomingText(id: string) {
      const row = message(id);
      return live && row && row.sender !== localKey
        ? { id, text: row.text, group: live.group, expiresAt: row.expiresAt }
        : undefined;
    },
  };
}
