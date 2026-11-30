// The MySQL 8.4 LTS driver (ADR 0010). This slice exports the error, the target, the session and
// version checks, the script protocol, live introspection and the catalog fingerprint; the executor
// and the migration loop follow.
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
export type { MysqlSession, MysqlTarget } from "./connection.ts";
export { MysqlExecutionError } from "./error.ts";
export { historyTables, inspectDatabase, parseColumnType } from "./inspect.ts";
export type { InspectionQuery, LiveSchema } from "./inspect.ts";
export { catalogFingerprint, fingerprintDifferences } from "./catalog.ts";
export type { CatalogFingerprint, FingerprintQuery } from "./catalog.ts";
export { checkScript, splitScript } from "./script.ts";
export type { ScriptGuard, ScriptStatement } from "./script.ts";
