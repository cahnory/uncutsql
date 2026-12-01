import { Data } from "effect";

/**
 * Every failure of the D1 driver. `statement` is the statement concerned, when there is one. As in
 * the SQLite driver, `migrationId` is the migration being executed and `appliedIds` the migrations
 * committed by the run before the failure.
 */
export class D1ExecutionError extends Data.TaggedError("D1ExecutionError")<{
  readonly appliedIds?: readonly number[];
  readonly message: string;
  readonly migrationId?: number;
  readonly statement?: string;
}> {}

export const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
