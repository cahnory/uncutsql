// The MySQL 8.4 LTS driver (ADR 0010). This slice exports the error, the target, the session and
// version checks and the script protocol; the executor and the migration loop follow.
export {
  checkNameCase,
  checkServerVersion,
  lowerCaseNamesMessage,
  parseTarget,
  passwordVariable,
  redactMessage,
  redactTarget,
  sessionSqlMode,
  sessionStatements,
} from "./connection.ts";
export type { MysqlTarget } from "./connection.ts";
export { MysqlExecutionError } from "./error.ts";
export { checkScript, splitScript } from "./script.ts";
export type { ScriptGuard, ScriptStatement } from "./script.ts";
