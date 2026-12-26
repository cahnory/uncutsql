// Relative-internal transaction-group test points. This module is deliberately not added to
// hook.ts: the development ./testing export must retain exactly its legacy StatementHook key.
import { Context } from "effect";

export interface GroupEvent {
  readonly firstStatement: number;
  readonly lastStatement: number;
  readonly migrationId: number;
  readonly point: "afterCommit" | "beforeCommit";
}

/**
 * Returning (or resolving to) true interrupts the run at that point. beforeCommit runs after the
 * one-row ROW_COUNT validation and before COMMIT; afterCommit runs only after COMMIT succeeded.
 * The hook receives no session and performs no same-session work.
 */
export const GroupHook = Context.Reference<(event: GroupEvent) => boolean | Promise<boolean>>(
  "@uncutsql/mysql-driver/GroupHook",
  { defaultValue: () => () => false },
);
