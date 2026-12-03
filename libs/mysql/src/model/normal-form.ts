// The MySQL normal form of ADR 0036 Decision 5: it folds only what the engine does not store.
import { Effect } from "effect";

import type { Constraint, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { constraintNames } from "../migration/names.ts";
import { supportIndexes } from "./indexes.ts";

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const sortKey = (item: Constraint): string =>
  JSON.stringify([item.kind, String(item.properties["name"] ?? "")]);

const normalTable = (table: DatabaseTable): DatabaseTable => {
  const named = constraintNames(table).map(({ constraint, name }): Constraint => {
    // The `index` name of a foreign key only names its supporting index.
    const { index: _, ...properties } = constraint.properties;
    return { ...constraint, properties: { ...properties, name } };
  });
  const indexes = [...(table.indexes ?? []), ...supportIndexes(table)];
  return {
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.filter((item) => item.kind !== "Check"),
    })),
    constraints: [
      ...table.constraints.filter((item) => item.kind !== "Check" && item.kind !== "ForeignKey"),
      ...named,
    ].toSorted((left, right) => byText(sortKey(left), sortKey(right))),
    ...(indexes.length ? { indexes } : {}),
  };
};

/**
 * Folds the column and table forms of `CHECK` into table constraints, gives every `CHECK` and
 * foreign key its name, written or derived (`<table>_chk_<n>`, `<table>_ibfk_<n>`), adds the
 * indexes InnoDB creates for foreign keys and drops their `index` names, and sorts constraints.
 * Everything else MySQL stores is kept.
 */
export const normalizeSchema = (model: DatabaseSchema): Effect.Effect<DatabaseSchema> =>
  Effect.sync(() => ({ ...model, tables: model.tables.map(normalTable) }));
