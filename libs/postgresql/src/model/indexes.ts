import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseIndex, SchemaValue } from "@uncutsql/core";

import type { CreateIndex, IndexTerm } from "../codecs/create-index.ts";
import type { Expression } from "../codecs/expression/types.ts";

/*
 * Indexes of ADR 0003 Decision 5. `key` is the index name, already folded by the decoder; terms
 * and `where` are semantic values. Expressions are their AST values, which hold no source
 * positions. Defaults are omitted so that equivalent spellings give equal models: `ASC`, and the
 * nulls ordering that matches the direction (`NULLS LAST` for ascending, `NULLS FIRST` for
 * descending). `where` is `null` without a predicate.
 */

type Properties = { [key: string]: SchemaValue };

const value = (item: unknown): SchemaValue => item as SchemaValue;

/** The semantic value of one index term. */
const termModel = (term: IndexTerm): SchemaValue => {
  const descending = term.order === "DESC";
  const nulls = term.nulls ?? (descending ? "FIRST" : "LAST");
  const properties: Properties = {
    ...(term.collation === undefined ? {} : { collation: term.collation }),
    expression: value(term.expression),
    ...(nulls === (descending ? "FIRST" : "LAST") ? {} : { nulls }),
    ...(descending ? { order: "DESC" } : {}),
  };
  return properties;
};

/** The model of a `CREATE INDEX` statement, attached to its table by the caller. */
export const indexModel = (statement: CreateIndex): DatabaseIndex => ({
  key: statement.name,
  name: statement.name,
  terms: statement.terms.map(termModel),
  unique: statement.unique,
  where: statement.where === undefined ? null : value(statement.where),
});

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (item: unknown): item is Readonly<Record<string, unknown>> =>
  typeof item === "object" && item !== null && !Array.isArray(item);

const termKeys = new Set(["collation", "expression", "nulls", "order"]);

const termSyntax = (label: string, term: SchemaValue): Effect.Effect<IndexTerm, EncodeError> => {
  if (
    !isRecord(term) ||
    Object.keys(term).some((key) => !termKeys.has(key)) ||
    !isRecord(term["expression"]) ||
    (term["collation"] !== undefined && typeof term["collation"] !== "string") ||
    (term["order"] !== undefined && term["order"] !== "DESC") ||
    (term["nulls"] !== undefined && term["nulls"] !== "FIRST" && term["nulls"] !== "LAST")
  ) {
    return refuse(`${label} has an index term unsupported by PostgreSQL`);
  }
  return Effect.succeed({
    ...(term["collation"] === undefined ? {} : { collation: term["collation"] as string }),
    expression: term["expression"] as unknown as Expression,
    ...(term["nulls"] === undefined ? {} : { nulls: term["nulls"] as "FIRST" | "LAST" }),
    ...(term["order"] === undefined ? {} : { order: "DESC" as const }),
  });
};

/**
 * The `CREATE INDEX` statement of an index of table `schema.table`. Unsupported values fail with
 * `EncodeError`; the caller checks that the written statements map back to the model.
 */
export const indexSyntax = (
  index: DatabaseIndex,
  schema: string,
  table: string,
): Effect.Effect<CreateIndex, EncodeError> =>
  Effect.gen(function* () {
    const label = `Index ${schema}.${String(index?.name)}`;
    if (
      !isRecord(index) ||
      typeof index.name !== "string" ||
      index.key !== index.name ||
      typeof index.unique !== "boolean" ||
      !Array.isArray(index.terms) ||
      (index.where !== null && !isRecord(index.where))
    ) {
      return yield* refuse(
        `${label} is unsupported by PostgreSQL: it needs a key equal to its name, a unique flag, terms and a where value`,
      );
    }
    const options: unknown = index.options;
    if (options !== undefined) {
      if (!isRecord(options)) {
        return yield* refuse(`Index ${index.name} of ${schema}.${table} has malformed options`);
      }
      // No index option is written yet (PGA-08-3 adds postgresql:method and postgresql:include).
      const [option] = Object.keys(options).sort();
      if (option !== undefined) {
        return yield* refuse(
          `Index ${index.name} of ${schema}.${table} has option ${option}, which PostgreSQL cannot write`,
        );
      }
    }
    const terms = yield* Effect.forEach(index.terms, (term) => termSyntax(label, term));
    return {
      _tag: "CreateIndex" as const,
      ifNotExists: false,
      name: index.name,
      schema,
      table,
      terms,
      unique: index.unique,
      ...(index.where === null ? {} : { where: index.where as unknown as Expression }),
    };
  });
