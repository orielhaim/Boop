import type { MarmotConversation } from "./native";

export function canQueueConversationText(
  conversation: Pick<
    MarmotConversation,
    "authorityReady" | "canSend" | "invited" | "participating" | "lifecycle"
  >,
) {
  // A joined chat can admit text to Marmot's durable outbox before live
  // authority arrives. Marmot still authorizes the submission and publication.
  return (
    conversation.lifecycle !== "reinitialized" &&
    !conversation.invited &&
    (conversation.authorityReady
      ? conversation.canSend
      : conversation.participating)
  );
}

export function createDirectChatOpening() {
  let current: { revision: number; result: Promise<string> } | undefined;
  return function open(revision: number, start: () => Promise<string>) {
    if (current?.revision === revision) return current.result;
    const previous = current?.result;
    const result = (
      previous ? previous.catch(() => undefined) : Promise.resolve()
    )
      .then(start)
      .catch((reason: unknown) => {
        if (current?.result === result) current = undefined;
        throw reason;
      });
    current = { revision, result };
    return result;
  };
}
