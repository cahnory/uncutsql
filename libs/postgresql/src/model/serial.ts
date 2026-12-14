import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type { DatabaseSchema, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { SerialSpelling } from "../codecs/type-name.ts";
import { serialSequenceName } from "../migration/names.ts";
import { unloggedOption } from "./table-options.ts";

/*
 * The inverse of the serial expansion of ADR 0022 Decision 3: which columns of a model are exactly
 * a serial column, so that `fromDatabaseSchema` writes `serial` and no `CREATE SEQUENCE`.
 */

/** The spelling written for each integer type. */
const spellings: Readonly<Record<string, SerialSpelling>> = {
  bigint: "bigserial",
  integer: "serial",
  smallint: "smallserial",
};

/** The key of a column in `SerialColumns.columns`. */
export const serialColumnKey = (table: string, column: string): string => `${table}\0${column}`;

export interface SerialColumns {
  /** The spelling to write, by `serialColumnKey` of the table key and the column name. */
  readonly columns: ReadonlyMap<string, SerialSpelling>;
  /** The keys of the sequences a serial column owns: no `CREATE SEQUENCE` is written for them. */
  readonly sequences: ReadonlySet<string>;
}

/** The columns of `model` whose model is exactly a serial expansion. */
export const serialColumns = (model: DatabaseSchema): SerialColumns => {
  const columns = new Map<string, SerialSpelling>();
  const sequences = new Set<string>();
  const byKey = new Map((model.sequences ?? []).map((item) => [tableKey(item.identity), item]));
  // How many defaults read each sequence: a serial sequence is read by its column only.
  const readers = new Map<string, number>();
  for (const table of model.tables) {
    for (const column of table.columns ?? []) {
      for (const constraint of column.constraints ?? []) {
        const expression = constraint.properties["expression"];
        const sequence = isRecord(expression) ? expression["sequence"] : undefined;
        if (
          constraint.kind === "Default" &&
          isRecord(expression) &&
          expression["_tag"] === "NextValue" &&
          isRecord(sequence)
        ) {
          const key = tableKey({
            name: sequence["name"] as string,
            schema: sequence["schema"] as string,
          });
          readers.set(key, (readers.get(key) ?? 0) + 1);
        }
      }
    }
  }
  for (const table of model.tables) {
    const schema = table.identity.schema;
    if (table.identity.catalog !== undefined || schema === undefined) {
      continue;
    }
    for (const column of table.columns ?? []) {
      const type = column.dataType;
      const constraints = column.constraints ?? [];
      const last = constraints.at(-1);
      if (
        !isRecord(type) ||
        Object.keys(type).length !== 1 ||
        typeof type["name"] !== "string" ||
        !Object.hasOwn(spellings, type["name"]) ||
        last?.kind !== "Default" ||
        Object.keys(last.properties).length !== 1 ||
        !constraints.some((item) => item.kind === "NotNull")
      ) {
        continue;
      }
      const name = serialSequenceName(table.name, column.name);
      const expected = { _tag: "NextValue", sequence: { name, schema } };
      const key = tableKey({ name, schema });
      const sequence = byKey.get(key);
      if (
        !schemaValueEqual(last.properties["expression"] as SchemaValue, expected as SchemaValue) ||
        sequence === undefined ||
        sequences.has(key) ||
        readers.get(key) !== 1 ||
        // A serial sequence has the persistence of its table (ADR 0056 Decision 2.9).
        !schemaValueEqual(
          sequence.definition,
          table.options?.[unloggedOption] === true
            ? { dataType: type["name"], unlogged: true }
            : { dataType: type["name"] },
        ) ||
        !schemaValueEqual(
          sequence.owner as unknown as SchemaValue,
          {
            column: column.name,
            table: { name: table.name, schema },
          } as SchemaValue,
        )
      ) {
        continue;
      }
      columns.set(serialColumnKey(tableKey(table.identity), column.name), spellings[type["name"]]!);
      sequences.add(key);
    }
  }
  return { columns, sequences };
};
