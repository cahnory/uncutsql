// @uncutsql/postgresql-driver (ADR 0004). The executor, `applyMigrations` and
// `rollbackMigration` arrive with their slices; this entry point exposes no `pg` type.
export { PostgresExecutionError } from "./error.ts";
export {
  checkServerVersion,
  parseTarget,
  redactMessage,
  redactTarget,
  setUpTransaction,
  transactionSettings,
  verifyServerVersion,
} from "./connection.ts";
export type { PostgresSession, PostgresTarget } from "./connection.ts";
export { scriptBody, splitScript } from "./script.ts";
export type { ScriptStatement } from "./script.ts";
