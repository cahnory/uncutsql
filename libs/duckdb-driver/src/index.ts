// @uncutsql/duckdb-driver (ADR 0014 Decision 7): the DuckDB 2.0.1 migration driver. `apply` and
// `rollback` follow the PostgreSQL loop with the file lock; `adopt`, `compact` and `extract` are not
// exported. This entry point exposes no `@duckdb/node-api` type.
import type { MigrationExecutor } from "@uncutsql/core";

import type { DuckdbExecutionError } from "./error.ts";
import { readCheckpoint, runMigrations } from "./execute.ts";

export { parseTarget } from "./connection.ts";
export { DuckdbExecutionError } from "./error.ts";
export { checkScript, splitScript } from "./script.ts";
export type { ScriptStatement } from "./script.ts";

/** Applies the pending migrations, one transaction per file. */
export const applyMigrations: MigrationExecutor<DuckdbExecutionError>["apply"] = (
  target,
  migrations,
  desired,
  verifySchema,
  start,
  options = {},
) => runMigrations("up", target, migrations, desired, verifySchema, start, { open: options });

/** Rolls back the latest applied migration with its down script. */
export const rollbackMigration: MigrationExecutor<DuckdbExecutionError>["apply"] = (
  target,
  migrations,
  desired,
  verifySchema,
  start,
  options = {},
) => runMigrations("down", target, migrations, desired, verifySchema, start, { open: options });

export const executor: MigrationExecutor<DuckdbExecutionError> = {
  apply: applyMigrations,
  checkpoint: (target, options = {}) => readCheckpoint(target, { open: options }),
  dialect: "duckdb",
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  name: "duckdb",
  rollback: rollbackMigration,
};
