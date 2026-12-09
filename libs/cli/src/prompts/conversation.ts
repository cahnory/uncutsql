import { createInterface } from "node:readline";

import { confirm, intro, isCancel, outro } from "@clack/prompts";
import { Console, Data, Effect } from "effect";

import { interactiveTerminal } from "../terminal.ts";

/** A cancelled or failed prompt. */
export class PromptError extends Data.TaggedError("PromptError")<{ readonly message: string }> {}

export const promptIO = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) =>
      new PromptError({ message: cause instanceof Error ? cause.message : String(cause) }),
    try: operation,
  });

const openConversation = (cancelled: string) => {
  const output = process.stderr;
  const reader = interactiveTerminal()
    ? undefined
    : createInterface({ input: process.stdin, output });
  reader?.on("SIGINT", () => reader.close());
  const lines = reader?.[Symbol.asyncIterator]();
  const line =
    lines &&
    ((message: string) =>
      promptIO(async () => {
        output.write(message);
        const result = await lines.next();
        return result.done ? undefined : result.value.trim();
      }));
  /** Fails with the cancellation message on a cancelled prompt or the end of the input. */
  const answer = <A>(value: A): Effect.Effect<Exclude<A, symbol | undefined>, PromptError> =>
    typeof value === "symbol" || value === undefined
      ? Effect.fail(new PromptError({ message: cancelled }))
      : Effect.succeed(value as Exclude<A, symbol | undefined>);
  return {
    answer,
    close: () => reader?.close(),
    confirm: (message: string, eofDeclines: boolean) =>
      Effect.gen(function* () {
        if (line) {
          const value = yield* line(`${message} [y/N] `);
          return value === undefined && eofDeclines
            ? false
            : /^(y|yes)$/i.test(yield* answer(value));
        }
        const value = yield* promptIO(() => confirm({ initialValue: false, message, output }));
        return !isCancel(value) && value;
      }),
    line,
    output,
  };
};

export type Conversation = ReturnType<typeof openConversation>;

export const withConversation = <A, E, R>(
  cancelled: string,
  use: (conversation: Conversation) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => openConversation(cancelled)),
    use,
    (conversation) => Effect.sync(conversation.close),
  );

export const reportCommand = <E, R>(title: string | undefined, run: Effect.Effect<string, E, R>) =>
  Effect.gen(function* () {
    if (!title || !interactiveTerminal() || !process.stdout.isTTY) {
      return yield* Console.log((yield* run).trimEnd());
    }
    intro(title, { output: process.stderr });
    const message = yield* run;
    outro(message.trimEnd(), { output: process.stderr });
  });
