// @uncutsql/duckdb-driver (ADR 0014 Decision 7): the DuckDB 2.0.1 migration driver. This entry
// point exposes no `@duckdb/node-api` type. The executor, `applyMigrations` and
// `rollbackMigration` arrive in later slices.
export { parseTarget } from "./connection.ts";
export { DuckdbExecutionError } from "./error.ts";
export { checkScript, splitScript } from "./script.ts";
export type { ScriptStatement } from "./script.ts";
