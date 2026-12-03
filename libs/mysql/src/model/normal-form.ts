// The normal form of the MySQL family, ADR 0036 Decision 5: it folds only what the engine does not store.
import { Effect } from "effect";

import type { Constraint, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { constraintNames } from "./constraint-names.ts";
import { supportIndexes } from "./indexes.ts";
import type { ModelRules } from "./profile.ts";

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

// The primary key stays first, where a model read from SQL holds it: lowering refuses a model
// that it cannot read back as given.
const sortKey = (item: Constraint): string =>
  JSON.stringify([item.kind !== "PrimaryKey", item.kind, String(item.properties["name"] ?? "")]);

const normalTable = (rules: ModelRules, table: DatabaseTable): DatabaseTable => {
  const named = constraintNames(table, rules.derivedNames).map(
    ({ constraint, name }): Constraint => {
      // The `index` name of a foreign key only names its supporting index.
      const { index: _, ...properties } = constraint.properties;
      return { ...constraint, properties: { ...properties, name } };
    },
  );
  const indexes = [...(table.indexes ?? []), ...supportIndexes(table, rules.usableKeyPart)];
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
 * foreign key its name, written or derived under the profile's rules, adds the indexes InnoDB
 * creates for foreign keys and drops their `index` names, and sorts constraints. Everything
 * else the server stores is kept.
 */
export const normalForm = (
  rules: ModelRules,
  model: DatabaseSchema,
): Effect.Effect<DatabaseSchema> =>
  Effect.sync(() => ({
    ...model,
    tables: model.tables.map((table) => normalTable(rules, table)),
  }));
