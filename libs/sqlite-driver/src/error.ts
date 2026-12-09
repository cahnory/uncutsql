import { Data, Effect } from "effect";

export class SqliteExecutionError extends Data.TaggedError("SqliteExecutionError")<{
  readonly appliedIds?: readonly number[];
  readonly message: string;
  readonly migrationId?: number;
}> {}

/** The message of a value thrown by the SQL library. */
export const causeMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Run a call into the SQL library, failing with its message. */
export const library = <A>(operation: () => A): Effect.Effect<A, SqliteExecutionError> =>
  Effect.try({
    catch: (cause) => new SqliteExecutionError({ message: causeMessage(cause) }),
    try: operation,
  });

/** Prefix the message of a failure with the operation it interrupted. */
export const labelled = (label: string) =>
  Effect.mapError(
    (error: SqliteExecutionError) =>
      new SqliteExecutionError({ message: `${label}: ${error.message}` }),
  );
