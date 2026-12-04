// The PostgreSQL normal form of ADR 0036 Decision 5: it folds only what the engine does not store.
import { Effect } from "effect";

import type { Constraint, DatabaseColumn, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { physicalConstraints } from "../migration/canonical.ts";
import { notNullName, primaryKeyColumns } from "../migration/names.ts";
import type { MigrationPlanError } from "../migration/plan.ts";
import { collateKind } from "./constraints.ts";

const withoutName = (item: Constraint): Constraint => {
  const { name: _name, ...properties } = item.properties;
  return { ...item, properties };
};

/**
 * The constraints that stay on a column: its collation, its `NOT NULL` (declared, or implied by a
 * primary key or an identity) with a name only when it is not the derived one, then identity,
 * default and generation, whose names PostgreSQL ignores. `NULL` and `COLLATE "default"` are not
 * stored.
 */
const columnConstraints = (
  table: DatabaseTable,
  column: DatabaseColumn,
  keyColumns: ReadonlySet<string>,
): readonly Constraint[] => {
  const constraints = column.constraints ?? [];
  const find = (kind: string) => constraints.find((item) => item.kind === kind);
  const collation = find(collateKind);
  const declared = constraints.filter((item) => item.kind === "NotNull");
  const named = declared.find((item) => {
    const name = item.properties["name"];
    return typeof name === "string" && name !== notNullName(table.name, column.name);
  });
  const comment = declared.find((item) => item.comment !== undefined)?.comment;
  const identity = find("Identity");
  const stored = [find("Default"), find("Generated")].filter((item) => item !== undefined);
  const notNull = declared.length > 0 || identity !== undefined || keyColumns.has(column.name);
  return [
    ...(collation === undefined || collation.properties["collation"] === "default"
      ? []
      : [collation]),
    ...(notNull
      ? [
          {
            ...(comment === undefined ? {} : { comment }),
            kind: "NotNull",
            properties: named === undefined ? {} : { name: named.properties["name"]! },
          },
        ]
      : []),
    ...[...(identity === undefined ? [] : [identity]), ...stored].map(withoutName),
  ];
};

const normalTable = (
  table: DatabaseTable,
  model: DatabaseSchema,
): Effect.Effect<DatabaseTable, MigrationPlanError> =>
  Effect.map(physicalConstraints(table, model), (constraints) => {
    const keyColumns = new Set(primaryKeyColumns(table) ?? []);
    return {
      ...table,
      columns: table.columns.map((column) => ({
        ...column,
        constraints: columnConstraints(table, column, keyColumns),
      })),
      constraints,
    };
  });

/**
 * Folds the column and table forms of `CHECK`, `PRIMARY KEY`, `UNIQUE` and foreign key
 * constraints into table constraints with their names, written or derived, and their referenced
 * columns, sorted by name. Everything PostgreSQL stores is kept.
 */
export const normalizeSchema = (
  model: DatabaseSchema,
): Effect.Effect<DatabaseSchema, MigrationPlanError> =>
  Effect.gen(function* () {
    const normal = (tables: readonly DatabaseTable[]) =>
      Effect.forEach(tables, (table) => normalTable(table, model));
    const tables = yield* normal(model.tables);
    const external = model.externals?.tables;
    return {
      ...model,
      tables,
      ...(external === undefined
        ? {}
        : { externals: { ...model.externals, tables: yield* normal(external) } }),
    };
  });
