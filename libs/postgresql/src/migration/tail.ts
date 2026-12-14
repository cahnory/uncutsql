// The tail re-creation (ADR 0047 Decision 3, and Decision 6 item 2 for downs): PostgreSQL appends
// columns, so an order comes by adding again every column from the first one out of place.

import type { DatabaseColumn, DatabaseTable, TableIdentity } from "@uncutsql/core";

import { isLeadingKind } from "../model/constraints.ts";
import type { MigrationWarning } from "./plan.ts";

/**
 * The names, in the order of `after`, of the columns to add again: those from the first position
 * where keeping `stayers` and appending the others does not give `after`. Empty when it does.
 */
export const tailNames = (
  after: DatabaseTable,
  stayers: readonly string[],
): ReadonlySet<string> => {
  const kept = new Set(stayers);
  const names = after.columns.map((column) => column.name);
  const appended = [...stayers, ...names.filter((name) => !kept.has(name))];
  const first = names.findIndex((name, position) => name !== appended[position]);
  return new Set(first < 0 ? [] : names.slice(first));
};

/**
 * `column` as a copy of the column `old`, written without `UPDATE` so that no trigger fires: a
 * stored generation, which `DROP EXPRESSION` then ends.
 */
export const copyColumn = (column: DatabaseColumn, old: string): DatabaseColumn => ({
  ...column,
  constraints: [
    // The collation, storage and compression are written inline; statistics and options are not.
    ...column.constraints.filter((item) => isLeadingKind(item.kind)),
    {
      kind: "Generated",
      properties: { expression: { _tag: "ColumnReference", column: old }, storage: "STORED" },
    },
  ],
});

/** PostgreSQL stops at 1600 column numbers per table. */
const columnNumberThreshold = 1400;

/** The warning of a tail re-creation that brings a table near the limit (Decision 6 (h)). */
export const columnNumberWarnings = (
  table: TableIdentity,
  count: number,
): readonly MigrationWarning[] =>
  count < columnNumberThreshold
    ? []
    : [
        {
          code: "ColumnNumberLimit",
          message: `Table ${table.schema}.${table.name} reaches ${count} column numbers with this migration, not counting columns dropped earlier, which count too: PostgreSQL never reuses a column number and stops at 1600. The way out is a full table rebuild, started on purpose.`,
          table,
        },
      ];
