export function createWindowCommands<Command extends { kind: string }, Result>(
  run: (command: Command, anchor?: string) => Promise<Result>,
) {
  type Work = {
    command: Command;
    anchor?: string;
    completion: ReturnType<typeof Promise.withResolvers<Result | undefined>>;
  };
  const pending: Work[] = [];
  let running = false;
  let closed = false;
  const paging = (command: Command) =>
    command.kind === "next" || command.kind === "previous";

  function discardPaging() {
    const index = pending.findIndex(({ command }) => paging(command));
    if (index !== -1) {
      pending.splice(index, 1)[0].completion.resolve(undefined);
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (!closed && pending.length) {
        const work = pending.shift()!;
        try {
          const result = await run(work.command, work.anchor);
          work.completion.resolve(closed ? undefined : result);
        } catch (error) {
          if (closed) work.completion.resolve(undefined);
          else work.completion.reject(error);
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    enqueue(command: Command, anchor?: string) {
      if (closed) return Promise.resolve(undefined);
      if (paging(command)) {
        const previous = pending.find((work) => paging(work.command));
        if (previous?.command.kind === command.kind) {
          previous.anchor = anchor;
          return previous.completion.promise;
        }
        discardPaging();
      } else if (
        command.kind === "jump" ||
        command.kind === "reveal" ||
        command.kind === "order_replies"
      ) {
        discardPaging();
      }
      const completion = Promise.withResolvers<Result | undefined>();
      pending.push({ command, anchor, completion });
      void drain();
      return completion.promise;
    },
    suspend: discardPaging,
    close() {
      closed = true;
      for (const work of pending.splice(0)) work.completion.resolve(undefined);
    },
  };
}
