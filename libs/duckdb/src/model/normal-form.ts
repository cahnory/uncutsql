// The normal form of DuckDB, ADR 0036 Decision 5. The model already folds column and table forms
// and holds no constraint names, so only the order of table constraints is left: `ADD PRIMARY KEY`
// and `ADD UNIQUE` append, whatever the place a schema file declares the key in.
import { Effect } from "effect";

import type { Constraint, DatabaseSchema, SchemaValue } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

/** A text of a value that does not depend on the order of its object fields. */
const text = (value: SchemaValue): string => {
  if (Array.isArray(value)) {
    return `[${value.map(text).join(",")}]`;
  }
  if (typeof value !== "object" || value === null) {
    return JSON.stringify(value);
  }
  const record = value as Readonly<Record<string, SchemaValue>>;
  return `{${Object.keys(record)
    .toSorted(compareCodePoints)
    .map((key) => `${JSON.stringify(key)}:${text(record[key]!)}`)
    .join(",")}}`;
};

const sortKey = (item: Constraint): string => `${item.kind}${text(item.properties)}`;

const byConstraint = (left: Constraint, right: Constraint): number =>
  compareCodePoints(sortKey(left), sortKey(right));

/** Sorts the constraints of each table. Everything else the engine stores is kept. */
export const normalizeSchema = (model: DatabaseSchema): Effect.Effect<DatabaseSchema> =>
  Effect.sync(() => ({
    ...model,
    tables: model.tables.map((table) => ({
      ...table,
      constraints: table.constraints.toSorted(byConstraint),
    })),
  }));
