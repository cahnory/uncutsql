import { Data } from "effect";

/** Every failure of the DuckDB driver. `statementNumber` counts from 1 over the whole script. */
export class DuckdbExecutionError extends Data.TaggedError("DuckdbExecutionError")<{
  readonly appliedIds?: readonly number[];
  readonly message: string;
  readonly migrationId?: number;
  readonly statementNumber?: number;
}> {}

export const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
