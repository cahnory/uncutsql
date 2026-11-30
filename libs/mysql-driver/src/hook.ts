// The internal test hook of ADR 0010 Decision 8 (partial-failure test 3). It is not exported from
// the package entry; tests provide it with `Effect.provideService`.
import { Context } from "effect";

export interface StatementEvent {
  readonly migrationId: number;
  /** `before` its execution, or `after` it executed and before its progress update. */
  readonly point: "after" | "before";
  readonly statement: number;
}

/**
 * Returning (or resolving to) true ends the driver's connection at that point, as a crash or Ctrl-C
 * would. The driver waits for a returned promise, so a test can change the database there.
 */
export const StatementHook = Context.Reference<
  (event: StatementEvent) => boolean | Promise<boolean>
>("@uncutsql/mysql-driver/StatementHook", { defaultValue: () => () => false });
