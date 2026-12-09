import { Data, Effect } from "effect";

/** A failed filesystem operation; `cause` keeps the Node.js error, `code` included. */
export class FileSystemError extends Data.TaggedError("FileSystemError")<{
  readonly cause?: unknown;
  readonly message: string;
}> {}

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Runs a filesystem call, failing with its error's message. */
export const tryFileSystem = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new FileSystemError({ cause, message: message(cause) }),
    try: operation,
  });

/** Whether the filesystem call failed with this Node.js error `code`. */
export const hasCode =
  (code: string) =>
  ({ cause }: FileSystemError) =>
    cause !== null && typeof cause === "object" && "code" in cause && cause.code === code;
