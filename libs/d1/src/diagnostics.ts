// D1's refusals at generate time (ADR 0016 Decision 3): rules of D1 that SQLite does not have.
import { Data } from "effect";

import type { DatabaseSchema, TableIdentity } from "@uncutsql/core";

/** One D1 refusal. `message` states the problem and ends with `remedy`. */
export interface D1MigrationDiagnostic {
  readonly code: "ReservedName" | "ColumnLimit" | "StatementTooLong";
  readonly message: string;
  readonly remedy: string;
  /**
   * The table concerned, as SQLite's model names it (`{ catalog: "main", name }`); for a view
   * or trigger, its own identity; for an index, its table.
   */
  readonly table: TableIdentity;
}

const tableLabel = (table: TableIdentity): string =>
  [table.catalog, table.schema, table.name].filter((part) => part !== undefined).join(".");

/** A migration that D1 would refuse, raised before anything reaches D1. */
export class D1PlanError extends Data.TaggedError("D1PlanError")<{
  readonly diagnostics: readonly D1MigrationDiagnostic[];
}> {
  override get message(): string {
    return this.diagnostics.map((item) => `${tableLabel(item.table)}: ${item.message}`).join("\n");
  }
}

/** D1's limit on the columns of a table (D1-7). */
export const maxColumns = 100;
/** D1's limit on the length of one SQL statement, in UTF-8 bytes (D1-7). */
export const maxStatementBytes = 100_000;

const reservedPrefix = /^_cf_/i;

const diagnostic = (
  code: D1MigrationDiagnostic["code"],
  table: TableIdentity,
  problem: string,
  remedy: string,
): D1MigrationDiagnostic => ({ code, message: `${problem} ${remedy}`, remedy, table });

const reserved = (kind: string, name: string, table: TableIdentity): D1MigrationDiagnostic[] =>
  reservedPrefix.test(name)
    ? [
        diagnostic(
          "ReservedName",
          table,
          `The ${kind} ${JSON.stringify(name)} starts with _cf_, a prefix D1 reserves for its own objects.`,
          `Rename the ${kind}.`,
        ),
      ]
    : [];

/** `ReservedName` and `ColumnLimit` over the tables, indexes, views and triggers of `after`. */
export const modelDiagnostics = (after: DatabaseSchema): readonly D1MigrationDiagnostic[] => [
  ...after.tables.flatMap((table) => [
    ...reserved("table", table.name, table.identity),
    ...(table.indexes ?? []).flatMap((index) => reserved("index", index.name, table.identity)),
    ...(table.columns.length > maxColumns
      ? [
          diagnostic(
            "ColumnLimit",
            table.identity,
            `The table has ${table.columns.length} columns; D1 allows at most ${maxColumns}.`,
            "Split the table.",
          ),
        ]
      : []),
  ]),
  ...(after.views ?? []).flatMap((view) => reserved("view", view.name, view.identity)),
  ...(after.triggers ?? []).flatMap((trigger) =>
    reserved("trigger", trigger.name, trigger.identity),
  ),
];

/** The `StatementTooLong` diagnostic of a statement of `bytes` UTF-8 bytes. */
export const statementTooLong = (table: TableIdentity, bytes: number): D1MigrationDiagnostic =>
  diagnostic(
    "StatementTooLong",
    table,
    `A migration statement is ${bytes} bytes long in UTF-8; D1 allows at most ${maxStatementBytes}.`,
    "Shorten the definition (view, trigger or CHECK).",
  );
