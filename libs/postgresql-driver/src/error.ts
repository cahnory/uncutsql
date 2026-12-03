import { Data } from "effect";

/**
 * Every failure of the PostgreSQL driver. Messages never contain the target's password. A failed
 * step after `COMMIT` (ADR 0030 Decision 5) sets `statementNumber` and `statementCount`, numbered
 * over the whole script.
 */
export class PostgresExecutionError extends Data.TaggedError("PostgresExecutionError")<{
  readonly appliedIds?: readonly number[];
  readonly message: string;
  readonly migrationId?: number;
  readonly statementCount?: number;
  readonly statementNumber?: number;
}> {}

export const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
