import { Data } from "effect";

/** Every failure of the PostgreSQL driver. Messages never contain the target's password. */
export class PostgresExecutionError extends Data.TaggedError("PostgresExecutionError")<{
  readonly appliedIds?: readonly number[];
  readonly message: string;
  readonly migrationId?: number;
}> {}

export const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
