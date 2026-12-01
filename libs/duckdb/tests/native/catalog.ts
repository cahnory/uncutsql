// Catalog snapshot of one DuckDB instance, for the native tests only (ADR 0013, Decision 7 item
// 4). Live introspection into a model belongs to the driver; this snapshot only compares two
// runs. Internal objects (the predefined schemas, `system` and `temp` catalogs) are excluded.
import type { DuckDBConnection } from "@duckdb/node-api";

import { rows } from "./probes.ts";

/** The rows of the user's catalog only: the current database, without internal objects. */
const user = "database_name = current_database() AND NOT internal";

const queries = {
  columns: `
    SELECT schema_name, table_name, column_name, column_index, data_type, is_nullable,
      column_default
    FROM duckdb_columns() WHERE ${user}`,
  // Constraint names are derived (P7), and `constraint_index` depends on placement only.
  constraints: `
    SELECT schema_name, table_name, constraint_name, constraint_type, constraint_text,
      expression, constraint_column_names, referenced_table, referenced_column_names
    FROM duckdb_constraints() WHERE database_name = current_database()`,
  indexes: `
    SELECT schema_name, table_name, index_name, is_unique, expressions
    FROM duckdb_indexes() WHERE database_name = current_database()`,
  schemas: `SELECT schema_name FROM duckdb_schemas() WHERE ${user}`,
  // `sql` is DuckDB's rendering of the parsed statement, which covers generated columns.
  tables: `
    SELECT schema_name, table_name, column_count, has_primary_key, check_constraint_count, sql
    FROM duckdb_tables() WHERE ${user}`,
  views: `SELECT schema_name, view_name, sql FROM duckdb_views() WHERE ${user}`,
} as const;

export type CatalogSnapshot = {
  readonly [K in keyof typeof queries]: readonly Readonly<Record<string, unknown>>[];
};

const compareRows = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Reads the catalog snapshot. Rows are sorted by their JSON text, so order never matters. */
export const catalogSnapshot = async (connection: DuckDBConnection): Promise<CatalogSnapshot> => {
  const entries: [string, readonly Record<string, unknown>[]][] = [];
  for (const [key, sql] of Object.entries(queries)) {
    entries.push([
      key,
      (await rows(connection, sql))
        .map((row) => [JSON.stringify(row), row] as const)
        .toSorted(([a], [b]) => compareRows(a, b))
        .map(([, row]) => row),
    ]);
  }
  return Object.fromEntries(entries) as CatalogSnapshot;
};

/** `[schema, table, column, data_type]` of every user column, sorted. */
export const columnTypes = async (
  connection: DuckDBConnection,
): Promise<readonly (readonly [string, string, string, string])[]> =>
  (
    await rows(
      connection,
      `SELECT schema_name, table_name, column_name, data_type FROM duckdb_columns() WHERE ${user}
       ORDER BY ALL`,
    )
  ).map(
    (row) =>
      [
        String(row["schema_name"]),
        String(row["table_name"]),
        String(row["column_name"]),
        String(row["data_type"]),
      ] as const,
  );
