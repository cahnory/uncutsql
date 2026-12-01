import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseIndex, DatabaseTable, SchemaValue } from "@uncutsql/core";

import type { CreateIndex, IndexTerm } from "../codecs/create-index.ts";
import { expressionModel } from "./constraints.ts";
import { foldKey } from "./names.ts";

/*
 * Indexes of ADR 0013 Decision 6. `CREATE INDEX` is a `DatabaseIndex` of its table, keyed by its
 * folded name, with `where: null` since DuckDB has no partial indexes. `UNIQUE` constraints are
 * not indexes: `duckdb_indexes()` lists only explicit ones. Index names are unique per schema
 * (P14). Terms the server refuses (nested-type columns, constant expressions) are not pre-empted
 * (P10).
 */

/**
 * The model of a term: `{ column }` with the folded name, or `{ expression }` with its semantic
 * value. `(name)` is a column term, since DuckDB stores it as the bare column.
 */
export const termModel = (term: IndexTerm): SchemaValue => {
  if ("column" in term) {
    return { column: foldKey(term.column) };
  }
  const { expression } = term;
  return expression._tag === "ColumnReference" && expression.path.length === 1
    ? { column: foldKey(expression.path[0]!) }
    : { expression: expressionModel(expression) };
};

/** The model of a `CREATE INDEX`. */
export const indexModel = (statement: CreateIndex): DatabaseIndex => ({
  key: foldKey(statement.name),
  name: statement.name,
  terms: statement.terms.map(termModel),
  unique: statement.unique,
  where: null,
});

/** The folded column keys of an index's column terms. */
export const termColumns = (index: DatabaseIndex): readonly string[] =>
  index.terms.flatMap((term) =>
    isRecord(term) && typeof term["column"] === "string" ? [term["column"]] : [],
  );

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactly = (value: Readonly<Record<string, unknown>>, key: string): boolean =>
  Object.keys(value).length === 1 && Object.hasOwn(value, key);

/**
 * The `CREATE INDEX` statements of a table model, qualified with its schema's declared name and
 * naming columns with their declared spellings. A key that is not the folded name, a `where`
 * other than `null`, unknown term shapes or columns fail with `EncodeError`.
 */
export const indexSyntax = (
  table: DatabaseTable,
  schema: string,
  column: (key: string) => string | undefined,
): Effect.Effect<readonly CreateIndex[], EncodeError> =>
  Effect.gen(function* () {
    const label = `${schema}.${table.name}`;
    if (table.indexes === undefined) {
      return [];
    }
    if (!Array.isArray(table.indexes)) {
      return yield* refuse(`Table ${label} has malformed indexes`);
    }
    const statements: CreateIndex[] = [];
    for (const index of table.indexes as readonly unknown[]) {
      if (
        !isRecord(index) ||
        typeof index["name"] !== "string" ||
        index["key"] !== foldKey(index["name"]) ||
        typeof index["unique"] !== "boolean"
      ) {
        return yield* refuse(
          `Table ${label} has an index whose key is not its folded name or without a unique flag`,
        );
      }
      const name = index["name"];
      const options = index["options"];
      if (options !== undefined) {
        if (!isRecord(options)) {
          return yield* refuse(`Index ${name} of ${label} has malformed options`);
        }
        const [option] = Object.keys(options).sort();
        if (option !== undefined) {
          return yield* refuse(
            `Index ${name} of ${label} has option ${option}, which DuckDB cannot write`,
          );
        }
      }
      if (index["where"] !== null) {
        return yield* refuse(`Index ${name} of ${label}: DuckDB has no partial indexes`);
      }
      const terms = index["terms"];
      if (!Array.isArray(terms) || terms.length === 0) {
        return yield* refuse(`Index ${name} of ${label} needs at least one term`);
      }
      const written: IndexTerm[] = [];
      for (const term of terms as readonly unknown[]) {
        if (isRecord(term) && hasExactly(term, "column") && typeof term["column"] === "string") {
          const declared = column(term["column"]);
          if (declared === undefined) {
            return yield* refuse(
              `Index ${name} of ${label} names column ${term["column"]}, unknown in its table`,
            );
          }
          written.push({ column: declared });
        } else if (isRecord(term) && hasExactly(term, "expression")) {
          // Asserted here; fromDatabaseSchema encodes, reparses and remaps the result.
          written.push({ expression: term["expression"] as never });
        } else {
          return yield* refuse(
            `Index ${name} of ${label} has a term unsupported by DuckDB: ${JSON.stringify(term)}`,
          );
        }
      }
      statements.push({
        _tag: "CreateIndex",
        name,
        schema,
        table: table.name,
        terms: written,
        unique: index["unique"],
      });
    }
    return statements;
  });
