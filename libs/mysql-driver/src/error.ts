import { Data } from "effect";

/** Every failure of the MySQL driver. Messages never contain the target's password. */
export class MysqlExecutionError extends Data.TaggedError("MysqlExecutionError")<{
  readonly appliedIds?: readonly number[];
  readonly message: string;
  readonly migrationId?: number;
  /** The number of statements of the failing script. */
  readonly statementCount?: number;
  /** The 1-based number of the failing statement in its script. */
  readonly statementNumber?: number;
}> {}

export const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
