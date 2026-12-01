// The catalog fingerprint of ADR 0014 Decision 7 item 2: the query set of the dialect's native
// `tests/native/catalog.ts`, as runtime code. It covers what the canonical model drops:
// expressions, defaults, generation, view text and derived constraint names. Internal pieces here
// use `@duckdb/node-api` types; the entry point exports none of them.
import type { DuckDBConnection } from "@duckdb/node-api";
import { Effect } from "effect";

import { describeCause, DuckdbExecutionError } from "./error.ts";

/** The applied-history table, which neither the fingerprint nor the live model covers. */
export const historyTable = "__uncutsql_migrations";

/** Rows of the current database only: the `system` and `temp` catalogs are excluded. */
export const current = "database_name = current_database()";

/** Rows of every table but the history table. */
export const notHistory = `NOT (schema_name = 'main' AND table_name = '${historyTable}')`;

/** The rows of `sql`, with JSON-safe values (`BIGINT` as text). */
export const readRows = (
  connection: DuckDBConnection,
  sql: string,
): Effect.Effect<readonly Readonly<Record<string, unknown>>[], DuckdbExecutionError> =>
  Effect.tryPromise({
    catch: (cause) =>
      new DuckdbExecutionError({
        message: `Cannot read the DuckDB catalog: ${describeCause(cause)}`,
      }),
    try: async () => (await connection.runAndReadAll(sql)).getRowObjectsJson(),
  });

const queries = {
  columns: `
    SELECT schema_name, table_name, column_name, column_index, data_type, is_nullable,
      column_default, is_generated, generation_expression
    FROM duckdb_columns() WHERE ${current} AND NOT internal AND ${notHistory}`,
  // `constraint_index` depends on history (fact 11); names are derived (P7).
  constraints: `
    SELECT schema_name, table_name, constraint_name, constraint_type, constraint_text,
      expression, constraint_column_names, referenced_table, referenced_column_names
    FROM duckdb_constraints() WHERE ${current} AND ${notHistory}`,
  indexes: `
    SELECT schema_name, table_name, index_name, is_unique, expressions, sql
    FROM duckdb_indexes() WHERE ${current} AND ${notHistory}`,
  schemas: `SELECT schema_name FROM duckdb_schemas() WHERE ${current} AND NOT internal`,
  // `sql` records placement (P7) and a history-dependent constraint order; the other queries
  // carry its content.
  tables: `
    SELECT schema_name, table_name, column_count, has_primary_key, check_constraint_count
    FROM duckdb_tables() WHERE ${current} AND NOT internal AND ${notHistory}`,
  views: `SELECT schema_name, view_name, sql FROM duckdb_views() WHERE ${current} AND NOT internal`,
} as const;

/** The catalog fingerprint: per query, its rows sorted by their JSON text. */
export type CatalogFingerprint = {
  readonly [K in keyof typeof queries]: readonly Readonly<Record<string, unknown>>[];
};

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Reads the catalog fingerprint of the connected database. Row order never matters. */
export const catalogFingerprint = (
  connection: DuckDBConnection,
): Effect.Effect<CatalogFingerprint, DuckdbExecutionError> =>
  Effect.gen(function* () {
    const entries: [string, readonly Readonly<Record<string, unknown>>[]][] = [];
    for (const [key, sql] of Object.entries(queries)) {
      const found = yield* readRows(connection, sql);
      entries.push([
        key,
        found
          .map((row) => [JSON.stringify(row), row] as const)
          .toSorted(([left], [right]) => byText(left, right))
          .map(([, row]) => row),
      ]);
    }
    return Object.fromEntries(entries) as CatalogFingerprint;
  });
